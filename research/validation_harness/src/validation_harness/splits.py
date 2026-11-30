"""DR-7 Purged & Embargoed Chronological Walk-Forward, Diagnostic CPCV, and CSCV PBO.

Implements:
- ``generate_nested_walkforward_splits``: expanding or rolling nested train/val/test
  folds with dynamic label-overlap purging based on ``resolve_dates`` (NOT fixed ``t + H``)
  and explicit dynamic embargo.
- ``generate_cpcv_diagnostic_splits``: Combinatorial Purged Cross-Validation explicitly
  tagged ``is_chronological_simulation = False`` and ``regime_tag = 'EXPERIMENT_ONLY_DIAGNOSTIC'``.
- ``pbo_cscv``: Bailey, Borwein, Lopez de Prado & Zhu Probability of Backtest Overfitting.
"""

from __future__ import annotations

import itertools
import math
from dataclasses import dataclass
from typing import Any, Literal, Sequence

import numpy as np
from scipy.stats import rankdata


@dataclass(frozen=True)
class NestedWalkForwardFold:
    fold_id: int
    train_indices: tuple[int, ...]
    val_indices: tuple[int, ...]
    test_indices: tuple[int, ...]
    purged_train_indices: tuple[int, ...]
    purged_val_indices: tuple[int, ...]
    embargoed_indices: tuple[int, ...]
    train_start: Any
    train_end: Any
    val_start: Any | None
    val_end: Any | None
    test_start: Any
    test_end: Any
    effective_embargo_periods: int
    is_chronological_simulation: Literal[True] = True
    regime_tag: Literal["CONFIRMATORY_CHRONOLOGICAL"] = "CONFIRMATORY_CHRONOLOGICAL"


@dataclass(frozen=True)
class CpcvDiagnosticSplit:
    split_id: int
    test_group_ids: tuple[int, ...]
    train_indices: tuple[int, ...]
    test_indices: tuple[int, ...]
    purged_indices: tuple[int, ...]
    embargoed_indices: tuple[int, ...]
    effective_embargo_periods: int
    is_chronological_simulation: Literal[False] = False
    regime_tag: Literal["EXPERIMENT_ONLY_DIAGNOSTIC"] = "EXPERIMENT_ONLY_DIAGNOSTIC"
    execution_authorized: Literal[False] = False


@dataclass(frozen=True)
class CpcvDiagnosticResult:
    n_groups: int
    k_test_groups: int
    n_splits: int
    splits: tuple[CpcvDiagnosticSplit, ...]
    is_chronological_simulation: Literal[False] = False
    regime_tag: Literal["EXPERIMENT_ONLY_DIAGNOSTIC"] = "EXPERIMENT_ONLY_DIAGNOSTIC"
    execution_authorized: Literal[False] = False


@dataclass(frozen=True)
class PboCscvResult:
    pbo: float
    n_submatrices: int
    n_combinations: int
    n_strategies: int
    logits: tuple[float, ...]
    oos_relative_ranks: tuple[float, ...]
    is_oos_rank_correlation: float
    is_chronological_simulation: Literal[False] = False
    regime_tag: Literal["EXPERIMENT_ONLY_DIAGNOSTIC"] = "EXPERIMENT_ONLY_DIAGNOSTIC"
    execution_authorized: Literal[False] = False


def _validate_signal_resolve_dates(
    signal_dates: Sequence[Any],
    resolve_dates: Sequence[Any],
) -> tuple[list[Any], list[Any], list[Any], dict[Any, int]]:
    n = len(signal_dates)
    if n == 0:
        raise ValueError("signal_dates must be non-empty")
    if len(resolve_dates) != n:
        raise ValueError(f"resolve_dates length ({len(resolve_dates)}) != signal_dates length ({n})")
    sig_list = list(signal_dates)
    res_list = list(resolve_dates)
    for i in range(n):
        if res_list[i] < sig_list[i]:
            raise ValueError(
                f"Observation {i} has resolve_date {res_list[i]!r} < signal_date {sig_list[i]!r}"
            )
    unique_dates = sorted(set(sig_list))
    date_pos = {d: i for i, d in enumerate(unique_dates)}
    return sig_list, res_list, unique_dates, date_pos


def generate_nested_walkforward_splits(
    signal_dates: Sequence[Any],
    resolve_dates: Sequence[Any],
    *,
    train_size: int,
    test_size: int,
    val_size: int = 0,
    step_size: int | None = None,
    embargo_periods: int | None = None,
    embargo_pct: float = 0.01,
    expanding: bool = True,
) -> tuple[NestedWalkForwardFold, ...]:
    """Generate chronological nested walk-forward splits with dynamic purging & embargo.

    Purging rule (dynamic by ``resolve_dates``):
    - Every training observation ``i`` with ``resolve_dates[i] >= val_start`` (or ``test_start``
      when ``val_size == 0``) is purged so NO label information crosses the split boundary.
    - Every validation observation ``j`` with ``resolve_dates[j] >= test_start`` is purged.
    - Dynamic embargo reserves ``effective_embargo_periods`` unique dates strictly between
      adjacent splits, recording all observations inside embargo buffers.
    """
    if train_size < 1 or test_size < 1 or val_size < 0:
        raise ValueError("train_size >= 1, test_size >= 1, val_size >= 0 required")
    step = test_size if step_size is None else int(step_size)
    if step < 1:
        raise ValueError(f"step_size must be >= 1, got {step}")
    if embargo_periods is not None and embargo_periods < 0:
        raise ValueError(f"embargo_periods must be >= 0, got {embargo_periods}")
    if not (math.isfinite(embargo_pct) and 0.0 <= embargo_pct < 0.5):
        raise ValueError(f"embargo_pct must be in [0, 0.5), got {embargo_pct}")

    sig_list, res_list, unique_dates, date_pos = _validate_signal_resolve_dates(signal_dates, resolve_dates)
    n_dates = len(unique_dates)

    # Dynamic embargo: either explicit or ceil(embargo_pct * n_dates) + 0
    if embargo_periods is not None:
        eff_embargo = int(embargo_periods)
    else:
        eff_embargo = int(math.ceil(embargo_pct * float(n_dates))) if embargo_pct > 0.0 else 0

    folds: list[NestedWalkForwardFold] = []
    fold_id = 1
    train_end_pos = train_size - 1

    while True:
        train_start_pos = 0 if expanding else max(0, train_end_pos - train_size + 1)

        if val_size > 0:
            val_start_pos = train_end_pos + 1 + eff_embargo
            val_end_pos = val_start_pos + val_size - 1
            test_start_pos = val_end_pos + 1 + eff_embargo
            test_end_pos = test_start_pos + test_size - 1
        else:
            val_start_pos = -1
            val_end_pos = -1
            test_start_pos = train_end_pos + 1 + eff_embargo
            test_end_pos = test_start_pos + test_size - 1

        if test_end_pos >= n_dates:
            break

        tr_start = unique_dates[train_start_pos]
        tr_end = unique_dates[train_end_pos]
        te_start = unique_dates[test_start_pos]
        te_end = unique_dates[test_end_pos]
        va_start = unique_dates[val_start_pos] if val_size > 0 else None
        va_end = unique_dates[val_end_pos] if val_size > 0 else None

        next_after_train = va_start if val_size > 0 else te_start

        train_idx: list[int] = []
        val_idx: list[int] = []
        test_idx: list[int] = []
        purged_train: list[int] = []
        purged_val: list[int] = []
        embargoed: list[int] = []

        for obs_i, (sd, rd) in enumerate(zip(sig_list, res_list)):
            p = date_pos[sd]
            if train_start_pos <= p <= train_end_pos:
                if rd >= next_after_train:
                    purged_train.append(obs_i)
                else:
                    train_idx.append(obs_i)
            elif val_size > 0 and train_end_pos < p < val_start_pos:
                embargoed.append(obs_i)
            elif val_size > 0 and val_start_pos <= p <= val_end_pos:
                if rd >= te_start:
                    purged_val.append(obs_i)
                else:
                    val_idx.append(obs_i)
            elif (val_size > 0 and val_end_pos < p < test_start_pos) or (
                val_size == 0 and train_end_pos < p < test_start_pos
            ):
                embargoed.append(obs_i)
            elif test_start_pos <= p <= test_end_pos:
                test_idx.append(obs_i)

        folds.append(
            NestedWalkForwardFold(
                fold_id=fold_id,
                train_indices=tuple(train_idx),
                val_indices=tuple(val_idx),
                test_indices=tuple(test_idx),
                purged_train_indices=tuple(purged_train),
                purged_val_indices=tuple(purged_val),
                embargoed_indices=tuple(embargoed),
                train_start=tr_start,
                train_end=tr_end,
                val_start=va_start,
                val_end=va_end,
                test_start=te_start,
                test_end=te_end,
                effective_embargo_periods=eff_embargo,
            )
        )
        fold_id += 1
        train_end_pos += step

    return tuple(folds)


def generate_cpcv_diagnostic_splits(
    signal_dates: Sequence[Any],
    resolve_dates: Sequence[Any],
    *,
    n_groups: int = 6,
    k_test_groups: int = 2,
    embargo_periods: int | None = None,
    embargo_pct: float = 0.01,
) -> CpcvDiagnosticResult:
    """Generate Combinatorial Purged Cross-Validation (CPCV) diagnostic splits.

    Explicitly marked ``is_chronological_simulation = False`` and
    ``regime_tag = 'EXPERIMENT_ONLY_DIAGNOSTIC'`` (never a substitute for chronological OOS).
    """
    if n_groups < 2 or k_test_groups < 1 or k_test_groups >= n_groups:
        raise ValueError(f"Invalid CPCV groups: n_groups={n_groups}, k_test_groups={k_test_groups}")
    if embargo_periods is not None and embargo_periods < 0:
        raise ValueError(f"embargo_periods must be >= 0, got {embargo_periods}")

    sig_list, res_list, unique_dates, date_pos = _validate_signal_resolve_dates(signal_dates, resolve_dates)
    n_dates = len(unique_dates)
    if n_dates < n_groups:
        raise ValueError(f"Need at least n_groups={n_groups} unique dates, got {n_dates}")

    eff_embargo = (
        int(embargo_periods)
        if embargo_periods is not None
        else (int(math.ceil(embargo_pct * float(n_dates))) if embargo_pct > 0.0 else 0)
    )

    # Partition unique date positions into n_groups contiguous blocks
    boundaries = np.linspace(0, n_dates, n_groups + 1, dtype=np.int64)
    group_pos_ranges: list[tuple[int, int]] = [
        (int(boundaries[g]), int(boundaries[g + 1]) - 1) for g in range(n_groups)
    ]

    # Map each observation to its group
    obs_group = [0] * len(sig_list)
    for idx, sd in enumerate(sig_list):
        p = date_pos[sd]
        for g, (lo, hi) in enumerate(group_pos_ranges):
            if lo <= p <= hi:
                obs_group[idx] = g
                break

    splits: list[CpcvDiagnosticSplit] = []
    for split_id, test_combo in enumerate(itertools.combinations(range(n_groups), k_test_groups), start=1):
        test_set = set(test_combo)
        test_indices: list[int] = [i for i, g in enumerate(obs_group) if g in test_set]

        # Build test interval spans (min signal_date .. max resolve_date) and post-test embargo position ranges
        test_date_spans: list[tuple[Any, Any]] = []
        embargo_pos_ranges: list[tuple[int, int]] = []
        for g in test_combo:
            g_lo, g_hi = group_pos_ranges[g]
            g_obs = [i for i in test_indices if obs_group[i] == g]
            if g_obs:
                span_start = min(sig_list[i] for i in g_obs)
                span_end = max(res_list[i] for i in g_obs)
                test_date_spans.append((span_start, span_end))
            if eff_embargo > 0 and g_hi + 1 < n_dates:
                embargo_pos_ranges.append((g_hi + 1, min(n_dates - 1, g_hi + eff_embargo)))

        train_indices: list[int] = []
        purged_indices: list[int] = []
        embargoed_indices: list[int] = []

        for i in range(len(sig_list)):
            if obs_group[i] in test_set:
                continue
            sd_i = sig_list[i]
            rd_i = res_list[i]
            pos_i = date_pos[sd_i]

            is_purged = any((sd_i <= t_end) and (rd_i >= t_start) for t_start, t_end in test_date_spans)
            if is_purged:
                purged_indices.append(i)
                continue

            is_embargoed = any(e_lo <= pos_i <= e_hi for e_lo, e_hi in embargo_pos_ranges)
            if is_embargoed:
                embargoed_indices.append(i)
                continue

            train_indices.append(i)

        splits.append(
            CpcvDiagnosticSplit(
                split_id=split_id,
                test_group_ids=tuple(test_combo),
                train_indices=tuple(train_indices),
                test_indices=tuple(test_indices),
                purged_indices=tuple(purged_indices),
                embargoed_indices=tuple(embargoed_indices),
                effective_embargo_periods=eff_embargo,
            )
        )

    return CpcvDiagnosticResult(
        n_groups=n_groups,
        k_test_groups=k_test_groups,
        n_splits=len(splits),
        splits=tuple(splits),
    )


def _score_columns(sub: np.ndarray, metric: Literal["sharpe", "mean"]) -> np.ndarray:
    means = np.mean(sub, axis=0)
    if metric == "mean":
        return means
    stds = np.std(sub, axis=0, ddof=1)
    return np.where(stds > 1e-12, means / stds, np.where(means > 0.0, np.inf, np.where(means < 0.0, -np.inf, 0.0)))


def pbo_cscv(
    performance_matrix: np.ndarray | Sequence[Sequence[float]],
    *,
    n_submatrices: int = 16,
    metric: Literal["sharpe", "mean"] = "sharpe",
) -> PboCscvResult:
    """Compute Bailey et al. (2014) Probability of Backtest Overfitting (PBO) via CSCV."""
    mat = np.asarray(performance_matrix, dtype=np.float64)
    if mat.ndim != 2 or mat.shape[1] < 2 or not np.all(np.isfinite(mat)):
        raise ValueError("performance_matrix must be finite 2D array (T, N_strategies >= 2)")
    t_total, n_strats = mat.shape
    if n_submatrices < 2 or n_submatrices % 2 != 0:
        raise ValueError(f"n_submatrices must be an even integer >= 2, got {n_submatrices}")
    if t_total < n_submatrices * 2:
        raise ValueError(f"T={t_total} too short for n_submatrices={n_submatrices} (need >= {n_submatrices * 2})")

    block_len = t_total // n_submatrices
    trimmed = mat[: block_len * n_submatrices, :]
    blocks = [trimmed[s * block_len : (s + 1) * block_len, :] for s in range(n_submatrices)]

    half = n_submatrices // 2
    all_idx = set(range(n_submatrices))
    logits: list[float] = []
    rel_ranks: list[float] = []
    is_winner_scores: list[float] = []
    oos_winner_scores: list[float] = []

    for is_combo in itertools.combinations(range(n_submatrices), half):
        oos_combo = tuple(sorted(all_idx - set(is_combo)))
        is_mat = np.vstack([blocks[s] for s in is_combo])
        oos_mat = np.vstack([blocks[s] for s in oos_combo])

        r_is = _score_columns(is_mat, metric)
        r_oos = _score_columns(oos_mat, metric)

        best_idx = int(np.argmax(r_is))
        oos_ranks = rankdata(r_oos, method="average")
        omega_bar = float(oos_ranks[best_idx]) / float(n_strats + 1)
        omega_clamped = min(1.0 - 1e-12, max(1e-12, omega_bar))
        lam = math.log(omega_clamped / (1.0 - omega_clamped))

        rel_ranks.append(omega_bar)
        logits.append(lam)
        is_winner_scores.append(float(r_is[best_idx]))
        oos_winner_scores.append(float(r_oos[best_idx]))

    n_combos = len(logits)
    pbo_val = float(sum(1 for lam in logits if lam <= 0.0) / float(n_combos))

    if len(is_winner_scores) >= 2 and np.std(is_winner_scores) > 1e-12 and np.std(oos_winner_scores) > 1e-12:
        r_is_rk = rankdata(is_winner_scores, method="average")
        r_oos_rk = rankdata(oos_winner_scores, method="average")
        corr = float(np.corrcoef(r_is_rk, r_oos_rk)[0, 1])
    else:
        corr = math.nan

    return PboCscvResult(
        pbo=pbo_val,
        n_submatrices=n_submatrices,
        n_combinations=n_combos,
        n_strategies=n_strats,
        logits=tuple(logits),
        oos_relative_ranks=tuple(rel_ranks),
        is_oos_rank_correlation=corr,
    )
