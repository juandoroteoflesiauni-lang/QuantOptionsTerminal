"""DR-7 Point-in-Time Invariants, Holdout Barrier, and Causal Truncation Replay Tests."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence

import numpy as np
import polars as pl


class HoldoutBarrierBreachError(RuntimeError):
    """Raised when unauthorized data crosses into the sealed holdout region."""


@dataclass(frozen=True)
class PitViolation:
    row_index: int
    code: str
    detail: str


@dataclass(frozen=True)
class PitValidationReport:
    valid: bool
    rows_checked: int
    violations: tuple[PitViolation, ...]
    violation_counts: dict[str, int]


@dataclass(frozen=True)
class HoldoutBarrierResult:
    holdout_start: Any
    phase: str
    holdout_authorized: bool
    pre_holdout_indices: tuple[int, ...]
    holdout_indices: tuple[int, ...]


@dataclass(frozen=True)
class TruncationCheckDetail:
    cut_index: int
    passed: bool
    nan_mask_identical: bool
    max_abs_diff: float
    shape_match: bool
    perturbed_future_checked: bool = False


@dataclass(frozen=True)
class CausalTruncationResult:
    passed: bool
    max_abs_diff: float
    nan_mask_identical: bool
    tol: float
    checks: tuple[TruncationCheckDetail, ...]
    failed_cuts: tuple[int, ...]


def _first_present(row: Mapping[str, Any], keys: Sequence[str]) -> tuple[bool, Any]:
    for k in keys:
        if k in row:
            return True, row[k]
    return False, None


def _is_finite_num(val: Any) -> bool:
    return val is not None and not isinstance(val, bool) and math.isfinite(float(val))


def validate_pit_invariants(
    records: Sequence[Mapping[str, Any]] | pl.DataFrame,
    *,
    strict_ohlc_envelope: bool = True,
) -> PitValidationReport:
    """Validate mandatory PIT invariants on every row:
    - ``high >= low`` (finite; plus optional ``low <= open/close <= high``)
    - ``volume >= 0`` (finite)
    - ``bar_closed == True`` (no forming-bar leakage)
    - ``effective_avail_utc <= emit_utc`` (causal availability precedes signal emission)
    """
    rows: list[Mapping[str, Any]]
    if isinstance(records, pl.DataFrame):
        rows = records.to_dicts()
    else:
        rows = list(records)

    violations: list[PitViolation] = []
    counts: dict[str, int] = {}

    def _add(idx: int, code: str, detail: str) -> None:
        violations.append(PitViolation(row_index=idx, code=code, detail=detail))
        counts[code] = counts.get(code, 0) + 1

    for idx, row in enumerate(rows):
        has_h, h_raw = _first_present(row, ("high", "h"))
        has_l, l_raw = _first_present(row, ("low", "l"))
        if not (has_h and has_l and _is_finite_num(h_raw) and _is_finite_num(l_raw)):
            _add(idx, "INVALID_HIGH_OR_LOW", f"high={h_raw!r}, low={l_raw!r}")
        else:
            h_f, l_f = float(h_raw), float(l_raw)
            if h_f < l_f:
                _add(idx, "HIGH_LT_LOW", f"high={h_f} < low={l_f}")
            if strict_ohlc_envelope:
                has_o, o_raw = _first_present(row, ("open", "o"))
                has_c, c_raw = _first_present(row, ("close", "c"))
                if has_o and _is_finite_num(o_raw) and not (l_f <= float(o_raw) <= h_f):
                    _add(idx, "OPEN_OUTSIDE_HL", f"open={o_raw} not in [{l_f}, {h_f}]")
                if has_c and _is_finite_num(c_raw) and not (l_f <= float(c_raw) <= h_f):
                    _add(idx, "CLOSE_OUTSIDE_HL", f"close={c_raw} not in [{l_f}, {h_f}]")

        has_v, v_raw = _first_present(row, ("volume", "W", "v"))
        if not (has_v and _is_finite_num(v_raw)) or float(v_raw) < 0.0:
            _add(idx, "NEGATIVE_OR_INVALID_VOLUME", f"volume={v_raw!r}")

        has_closed, closed_raw = _first_present(row, ("bar_closed",))
        if not has_closed or closed_raw is not True:
            _add(idx, "BAR_NOT_CLOSED", f"bar_closed={closed_raw!r}")

        has_avail, avail_raw = _first_present(row, ("effective_avail_utc", "available_at_utc_s"))
        has_emit, emit_raw = _first_present(row, ("emit_utc", "decision_ts_utc_s"))
        if not has_avail or avail_raw is None or not has_emit or emit_raw is None:
            _add(idx, "MISSING_PIT_TIMESTAMPS", f"effective_avail_utc={avail_raw!r}, emit_utc={emit_raw!r}")
        else:
            if avail_raw > emit_raw:
                _add(
                    idx,
                    "FUTURE_LEAK_AVAIL_GT_EMIT",
                    f"effective_avail_utc={avail_raw!r} > emit_utc={emit_raw!r}",
                )

    return PitValidationReport(
        valid=len(violations) == 0,
        rows_checked=len(rows),
        violations=tuple(violations),
        violation_counts=counts,
    )


def enforce_holdout_barrier(
    timestamps_or_dates: Sequence[Any],
    holdout_start: Any,
    *,
    phase: str,
    allow_holdout: bool = False,
) -> HoldoutBarrierResult:
    """Enforce chronological separation from the sealed holdout region.

    Raises ``HoldoutBarrierBreachError`` if any observation ``>= holdout_start`` is
    present while holdout access is forbidden (``not allow_holdout`` or ``phase == 'EXPLORATORY'``).
    """
    authorized = bool(allow_holdout) and phase != "EXPLORATORY"
    pre_idx: list[int] = []
    ho_idx: list[int] = []
    for idx, val in enumerate(timestamps_or_dates):
        if val >= holdout_start:
            ho_idx.append(idx)
        else:
            pre_idx.append(idx)

    if ho_idx and not authorized:
        first_i = ho_idx[0]
        raise HoldoutBarrierBreachError(
            f"Holdout barrier breached under phase={phase!r} (allow_holdout={allow_holdout}): "
            f"{len(ho_idx)} observations >= holdout_start={holdout_start!r} "
            f"(first breach at idx={first_i}, value={timestamps_or_dates[first_i]!r})"
        )

    return HoldoutBarrierResult(
        holdout_start=holdout_start,
        phase=phase,
        holdout_authorized=authorized,
        pre_holdout_indices=tuple(pre_idx),
        holdout_indices=tuple(ho_idx),
    )


def _slice_series(series: Any, cut: int) -> Any:
    if isinstance(series, pl.DataFrame):
        return series.slice(0, cut)
    return series[:cut]


def _series_len(series: Any) -> int:
    if isinstance(series, pl.DataFrame):
        return series.height
    return len(series)


def causal_replay_and_truncation_test(
    compute_fn: Callable[[Any], np.ndarray | Sequence[float]],
    series: Any,
    truncation_points: Sequence[int],
    *,
    tol: float = 1e-12,
    perturb_future_fn: Callable[[Any, int], Any] | None = None,
) -> CausalTruncationResult:
    """Verify strict prefix causality via truncation replay (and optional future perturbation).

    Requires BOTH:
    - Exact ``NaN`` (and ``±Inf``) mask identity on ``[:cut]``.
    - ``max_abs_diff <= tol`` on all finite entries in ``[:cut]``.
    """
    if not (math.isfinite(tol) and tol >= 0.0):
        raise ValueError(f"tol must be finite >= 0, got {tol!r}")

    n_total = _series_len(series)
    if n_total == 0:
        raise ValueError("series must be non-empty")
    if len(truncation_points) == 0:
        raise ValueError("truncation_points must be non-empty")

    full_arr = np.asarray(compute_fn(series), dtype=np.float64)
    checks: list[TruncationCheckDetail] = []
    failed_cuts: list[int] = []
    global_max_diff = 0.0
    all_nan_identical = True

    def _compare_prefix(ref_slice: np.ndarray, cand_slice: np.ndarray) -> tuple[bool, bool, float, bool]:
        if ref_slice.shape != cand_slice.shape:
            return False, False, math.inf, False
        ref_nan = np.isnan(ref_slice)
        cand_nan = np.isnan(cand_slice)
        nan_ok = bool(np.array_equal(ref_nan, cand_nan))
        inf_ok = bool(np.array_equal(np.isposinf(ref_slice), np.isposinf(cand_slice))) and bool(
            np.array_equal(np.isneginf(ref_slice), np.isneginf(cand_slice))
        )
        finite_mask = np.isfinite(ref_slice) & np.isfinite(cand_slice)
        if np.any(finite_mask):
            max_d = float(np.max(np.abs(ref_slice[finite_mask] - cand_slice[finite_mask])))
        else:
            max_d = 0.0
        ok = nan_ok and inf_ok and (max_d <= tol)
        return ok, nan_ok, max_d, True

    for cut in truncation_points:
        if not (1 <= cut < n_total):
            raise ValueError(f"Truncation cut {cut} out of valid range [1, {n_total - 1}]")
        prefix = _slice_series(series, cut)
        trunc_arr = np.asarray(compute_fn(prefix), dtype=np.float64)
        ref_slice = full_arr[:cut]
        ok, nan_ok, max_d, shape_ok = _compare_prefix(ref_slice, trunc_arr)

        perturbed_checked = False
        if perturb_future_fn is not None:
            perturbed_checked = True
            pert_series = perturb_future_fn(series, cut)
            pert_arr = np.asarray(compute_fn(pert_series), dtype=np.float64)
            p_ok, p_nan_ok, p_max_d, p_shape_ok = _compare_prefix(ref_slice, pert_arr[:cut])
            ok = ok and p_ok
            nan_ok = nan_ok and p_nan_ok
            shape_ok = shape_ok and p_shape_ok
            max_d = max(max_d, p_max_d)

        if not nan_ok:
            all_nan_identical = False
        if math.isfinite(max_d):
            global_max_diff = max(global_max_diff, max_d)
        else:
            global_max_diff = math.inf
        if not ok:
            failed_cuts.append(cut)

        checks.append(
            TruncationCheckDetail(
                cut_index=int(cut),
                passed=ok,
                nan_mask_identical=nan_ok,
                max_abs_diff=max_d,
                shape_match=shape_ok,
                perturbed_future_checked=perturbed_checked,
            )
        )

    return CausalTruncationResult(
        passed=len(failed_cuts) == 0,
        max_abs_diff=global_max_diff,
        nan_mask_identical=all_nan_identical,
        tol=tol,
        checks=tuple(checks),
        failed_cuts=tuple(failed_cuts),
    )
