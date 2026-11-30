"""DR-7 Dependence-Aware Statistical Inference, Multiple Testing Control, Power & Drift.

Implements:
- ``whole_date_stationary_bootstrap`` (Politis-Romano whole-date resampling with ``horizon_floor``)
- ``newey_west_se`` (Bartlett kernel HAC standard error)
- ``romano_wolf_stepdown_pvals`` (stepdown FWER control with guaranteed monotonicity)
- ``hansen_spa_test`` (Superior Predictive Ability: lower / consistent / upper p-values)
- ``model_confidence_set`` (Hansen, Lunde & Nason 2011 sequential elimination)
- ``clark_west_nested_test`` (Clark & West 2007 MSPE-adjusted test for nested models)
- ``bh_fdr_adjust`` & ``by_fdr_adjust`` (explicitly tagged ``EXPLORATORY_SCREENING_ONLY``)
- ``prospective_power_and_mde`` (prospective-only; blocks retrospective post-hoc power;
  sets ``underpowered_block = power_at_mre < 0.60``)
- ``cusum_drift_monitor`` (two-sided Page CUSUM sequential drift detector)
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal, Sequence

import numpy as np
from scipy.special import ndtr
from scipy.stats import norm


@dataclass(frozen=True)
class StationaryBootstrapResult:
    indices: np.ndarray
    n_dates: int
    n_boot: int
    effective_block_len: float
    horizon_floor: int
    seed: int


@dataclass(frozen=True)
class NeweyWestResult:
    mean: float
    se: float
    long_run_variance: float
    t_stat: float
    p_value_two_sided: float
    p_value_greater: float
    n_obs: int
    max_lag: int


@dataclass(frozen=True)
class RomanoWolfStepdownResult:
    names: tuple[str, ...]
    observed_t_stats: dict[str, float]
    raw_p_values: dict[str, float]
    adjusted_p_values: dict[str, float]
    ordered_names: tuple[str, ...]
    n_boot: int
    effective_block_len: float
    seed: int


@dataclass(frozen=True)
class HansenSpaResult:
    t_stat: float
    p_value: float
    p_lower: float
    p_consistent: float
    p_upper: float
    best_model_idx: int
    center_mode: Literal["consistent", "lower", "upper"]
    n_boot: int
    effective_block_len: float
    seed: int


@dataclass(frozen=True)
class ModelConfidenceSetResult:
    included_indices: tuple[int, ...]
    included_names: tuple[str, ...]
    eliminated_order: tuple[int, ...]
    p_values: dict[str, float]
    p_values_by_index: tuple[float, ...]
    alpha: float
    n_boot: int
    effective_block_len: float
    seed: int


@dataclass(frozen=True)
class ClarkWestResult:
    mean_adjusted_diff: float
    se_hac: float
    t_stat: float
    p_value_one_sided: float
    n_obs: int
    max_lag: int


@dataclass(frozen=True)
class FdrAdjustmentResult:
    method: Literal["BENJAMINI_HOCHBERG", "BENJAMINI_YEKUTIELI"]
    alpha: float
    q_values: tuple[float | None, ...]
    rejected: tuple[bool, ...]
    regime_tag: Literal["EXPLORATORY_SCREENING_ONLY"] = "EXPLORATORY_SCREENING_ONLY"
    execution_authorized: Literal[False] = False


@dataclass(frozen=True)
class ProspectivePowerResult:
    n_obs: int
    effective_n: float
    sigma: float
    mre: float
    alpha: float
    alpha_effective: float
    target_power: float
    min_power_gate: float
    power_at_mre: float
    mde_at_target_power: float
    required_n_for_target_power: int
    underpowered_block: bool
    is_prospective_only: Literal[True] = True


@dataclass(frozen=True)
class CusumDriftResult:
    alarm_triggered: bool
    first_alarm_index: int | None
    alarm_direction: Literal["NONE", "POSITIVE", "NEGATIVE"]
    max_pos_cusum: float
    max_neg_cusum: float
    s_pos: tuple[float, ...]
    s_neg: tuple[float, ...]
    sigma_used: float
    allowance_k: float
    threshold_h: float


def whole_date_stationary_bootstrap(
    n_dates: int,
    *,
    n_boot: int = 1000,
    avg_block_len: float | None = None,
    horizon_floor: int = 5,
    seed: int = 42,
) -> StationaryBootstrapResult:
    """Politis-Romano circular stationary bootstrap resampling whole dates with ``horizon_floor``."""
    if n_dates < 1 or n_boot < 1:
        raise ValueError(f"n_dates ({n_dates}) and n_boot ({n_boot}) must be >= 1")
    if horizon_floor < 1:
        raise ValueError(f"horizon_floor must be >= 1, got {horizon_floor}")
    if avg_block_len is not None and not (math.isfinite(avg_block_len) and avg_block_len >= 1.0):
        raise ValueError(f"avg_block_len must be finite >= 1.0, got {avg_block_len!r}")

    eff_len = float(horizon_floor) if avg_block_len is None else max(float(horizon_floor), float(avg_block_len))
    p_stop = 1.0 / eff_len

    rng = np.random.default_rng(np.random.PCG64(seed))
    paths = np.empty((n_boot, n_dates), dtype=np.int64)
    starts = rng.integers(0, n_dates, size=(n_boot, n_dates))
    breaks = rng.random(size=(n_boot, n_dates)) < p_stop
    paths[:, 0] = starts[:, 0]
    for t in range(1, n_dates):
        paths[:, t] = np.where(breaks[:, t], starts[:, t], (paths[:, t - 1] + 1) % n_dates)

    return StationaryBootstrapResult(
        indices=paths,
        n_dates=n_dates,
        n_boot=n_boot,
        effective_block_len=eff_len,
        horizon_floor=horizon_floor,
        seed=seed,
    )


def newey_west_se(
    series: Sequence[float] | np.ndarray,
    *,
    max_lag: int | None = None,
) -> NeweyWestResult:
    """Newey-West (1987) Bartlett kernel HAC standard error for the sample mean."""
    arr = np.asarray(series, dtype=np.float64).ravel()
    if arr.size < 2 or not np.all(np.isfinite(arr)):
        return NeweyWestResult(
            mean=math.nan,
            se=math.nan,
            long_run_variance=math.nan,
            t_stat=math.nan,
            p_value_two_sided=math.nan,
            p_value_greater=math.nan,
            n_obs=int(arr.size),
            max_lag=0 if max_lag is None else int(max_lag),
        )

    t_n = int(arr.size)
    if max_lag is None:
        lag = min(t_n - 1, max(0, int(math.floor(4.0 * ((t_n / 100.0) ** (2.0 / 9.0))))))
    else:
        if max_lag < 0:
            raise ValueError(f"max_lag must be >= 0, got {max_lag}")
        lag = min(t_n - 1, int(max_lag))

    mean_v = float(np.mean(arr))
    u = arr - mean_v
    gamma_0 = float(np.dot(u, u)) / float(t_n)
    omega = gamma_0
    for ell in range(1, lag + 1):
        w_ell = 1.0 - float(ell) / float(lag + 1)
        gamma_ell = float(np.dot(u[ell:], u[:-ell])) / float(t_n)
        omega += 2.0 * w_ell * gamma_ell

    if not math.isfinite(omega) or omega <= 1e-24:
        return NeweyWestResult(
            mean=mean_v,
            se=math.nan,
            long_run_variance=omega,
            t_stat=math.nan,
            p_value_two_sided=math.nan,
            p_value_greater=math.nan,
            n_obs=t_n,
            max_lag=lag,
        )

    se = math.sqrt(omega / float(t_n))
    t_stat = mean_v / se
    p_greater = float(1.0 - ndtr(t_stat))
    p_two = float(2.0 * (1.0 - ndtr(abs(t_stat))))
    return NeweyWestResult(
        mean=mean_v,
        se=se,
        long_run_variance=omega,
        t_stat=t_stat,
        p_value_two_sided=p_two,
        p_value_greater=p_greater,
        n_obs=t_n,
        max_lag=lag,
    )


def romano_wolf_stepdown_pvals(
    returns_matrix: np.ndarray | Sequence[Sequence[float]],
    *,
    n_boot: int = 1000,
    avg_block_len: float | None = None,
    horizon_floor: int = 5,
    seed: int = 42,
    names: Sequence[str] | None = None,
) -> RomanoWolfStepdownResult:
    """Romano-Wolf (2005, 2016) studentized stepdown FWER p-values via whole-date stationary bootstrap."""
    mat = np.asarray(returns_matrix, dtype=np.float64)
    if mat.ndim == 1:
        mat = mat[:, None]
    if mat.ndim != 2 or mat.shape[0] < 3 or mat.shape[1] < 1 or not np.all(np.isfinite(mat)):
        raise ValueError("returns_matrix must be finite 2D array (T >= 3, M >= 1)")

    t_n, m_n = mat.shape
    col_names = tuple(names) if names is not None else tuple(f"H{i}" for i in range(m_n))
    if len(col_names) != m_n:
        raise ValueError("names length must match number of columns")

    obs_means = np.mean(mat, axis=0)
    obs_sds = np.std(mat, axis=0, ddof=1)
    obs_ses = obs_sds / math.sqrt(float(t_n))
    obs_t = np.where(obs_ses > 1e-12, obs_means / np.where(obs_ses > 1e-12, obs_ses, 1.0), math.nan)

    boot = whole_date_stationary_bootstrap(
        t_n, n_boot=n_boot, avg_block_len=avg_block_len, horizon_floor=horizon_floor, seed=seed
    )
    paths = boot.indices  # (B, T)

    t_star = np.full((m_n, n_boot), -np.inf, dtype=np.float64)
    raw_p_arr = np.full(m_n, math.nan, dtype=np.float64)
    for j in range(m_n):
        if not math.isfinite(float(obs_t[j])):
            continue
        b_samples = mat[:, j][paths]  # (B, T)
        b_means = np.mean(b_samples, axis=1)
        b_sds = np.std(b_samples, axis=1, ddof=1)
        b_ses = b_sds / math.sqrt(float(t_n))
        good = b_ses > 1e-12
        t_vals = np.where(good, (b_means - obs_means[j]) / np.where(good, b_ses, 1.0), -np.inf)
        t_star[j, :] = t_vals
        finite_null = t_vals[np.isfinite(t_vals)]
        if finite_null.size > 0:
            raw_p_arr[j] = float((1 + int(np.sum(finite_null >= obs_t[j]))) / float(finite_null.size + 1))

    evaluable = [j for j in range(m_n) if math.isfinite(float(obs_t[j]))]
    order = sorted(evaluable, key=lambda idx: (-float(obs_t[idx]), col_names[idx]))

    adj_p: dict[str, float] = {name: math.nan for name in col_names}
    prev_p = 0.0
    for step_pos, idx in enumerate(order):
        remaining = order[step_pos:]
        max_null = np.max(t_star[remaining, :], axis=0)
        finite_max = max_null[np.isfinite(max_null)]
        if finite_max.size == 0:
            step_p = 1.0
        else:
            cnt = int(np.sum(finite_max >= obs_t[idx]))
            raw_step = float((1 + cnt) / float(finite_max.size + 1))
            step_p = min(1.0, max(prev_p, raw_step))
        prev_p = step_p
        adj_p[col_names[idx]] = step_p

    return RomanoWolfStepdownResult(
        names=col_names,
        observed_t_stats={col_names[j]: float(obs_t[j]) for j in range(m_n)},
        raw_p_values={col_names[j]: float(raw_p_arr[j]) for j in range(m_n)},
        adjusted_p_values=adj_p,
        ordered_names=tuple(col_names[i] for i in order),
        n_boot=n_boot,
        effective_block_len=boot.effective_block_len,
        seed=seed,
    )


def hansen_spa_test(
    loss_diffs: np.ndarray | Sequence[Sequence[float]],
    *,
    n_boot: int = 1000,
    avg_block_len: float | None = None,
    horizon_floor: int = 5,
    seed: int = 42,
    center_mode: Literal["consistent", "lower", "upper"] = "consistent",
) -> HansenSpaResult:
    """Hansen (2005) Test for Superior Predictive Ability (SPA).

    ``loss_diffs`` has shape ``(T, K)`` where ``d_{t,k} = L_{t,0} - L_{t,k}`` (positive means
    model ``k`` beats benchmark ``0``). Evaluates ``p_lower <= p_consistent <= p_upper`` on the
    identical whole-date stationary bootstrap draws.
    """
    mat = np.asarray(loss_diffs, dtype=np.float64)
    if mat.ndim == 1:
        mat = mat[:, None]
    if mat.ndim != 2 or mat.shape[0] < 4 or mat.shape[1] < 1 or not np.all(np.isfinite(mat)):
        raise ValueError("loss_diffs must be finite 2D array (T >= 4, K >= 1)")

    t_n, k_n = mat.shape
    d_bar = np.mean(mat, axis=0)

    # Estimate long-run std omega_k via Newey-West HAC
    omegas = np.empty(k_n, dtype=np.float64)
    for k in range(k_n):
        nw = newey_west_se(mat[:, k])
        omegas[k] = math.sqrt(nw.long_run_variance) if (math.isfinite(nw.long_run_variance) and nw.long_run_variance > 1e-24) else math.nan

    valid_k = np.isfinite(omegas) & (omegas > 1e-12)
    if not np.any(valid_k):
        raise ValueError("All candidate loss differentials have degenerate zero variance")

    sqrt_t = math.sqrt(float(t_n))
    std_stats = np.where(valid_k, (sqrt_t * d_bar) / np.where(valid_k, omegas, 1.0), -np.inf)
    best_idx = int(np.argmax(std_stats))
    t_spa = float(max(0.0, float(std_stats[best_idx])))

    # Hansen (2005) recentering thresholds
    c_thresh = -math.sqrt(2.0 * math.log(math.log(float(max(t_n, 4)))))
    mu_lower = np.minimum(0.0, d_bar)
    mu_consistent = np.where(std_stats <= c_thresh, d_bar, 0.0)
    mu_upper = np.zeros(k_n, dtype=np.float64)

    boot = whole_date_stationary_bootstrap(
        t_n, n_boot=n_boot, avg_block_len=avg_block_len, horizon_floor=horizon_floor, seed=seed
    )
    paths = boot.indices  # (B, T)

    # Compute bootstrap mean differentials B x K
    boot_means = np.empty((n_boot, k_n), dtype=np.float64)
    for k in range(k_n):
        boot_means[:, k] = np.mean(mat[:, k][paths], axis=1)

    centered_boot = boot_means - d_bar[None, :]

    def _p_for_mu(mu_vec: np.ndarray) -> float:
        z_bar = centered_boot + mu_vec[None, :]
        t_mat = np.where(valid_k[None, :], (sqrt_t * z_bar) / np.where(valid_k[None, :], omegas[None, :], 1.0), -np.inf)
        t_boot = np.maximum(0.0, np.max(t_mat, axis=1))
        cnt = int(np.sum(t_boot >= t_spa))
        return float((1 + cnt) / float(n_boot + 1))

    p_l = _p_for_mu(mu_lower)
    p_c = _p_for_mu(mu_consistent)
    p_u = _p_for_mu(mu_upper)
    p_sel = p_c if center_mode == "consistent" else (p_l if center_mode == "lower" else p_u)

    return HansenSpaResult(
        t_stat=t_spa,
        p_value=p_sel,
        p_lower=p_l,
        p_consistent=p_c,
        p_upper=p_u,
        best_model_idx=best_idx,
        center_mode=center_mode,
        n_boot=n_boot,
        effective_block_len=boot.effective_block_len,
        seed=seed,
    )


def model_confidence_set(
    losses: np.ndarray | Sequence[Sequence[float]],
    *,
    alpha: float = 0.10,
    n_boot: int = 1000,
    avg_block_len: float | None = None,
    horizon_floor: int = 5,
    seed: int = 42,
    model_names: Sequence[str] | None = None,
) -> ModelConfidenceSetResult:
    """Hansen, Lunde & Nason (2011) Model Confidence Set (T_max statistic; lower loss is better)."""
    mat = np.asarray(losses, dtype=np.float64)
    if mat.ndim != 2 or mat.shape[0] < 4 or mat.shape[1] < 1 or not np.all(np.isfinite(mat)):
        raise ValueError("losses must be finite 2D array (T >= 4, M >= 1)")
    if not (0.0 < alpha < 1.0):
        raise ValueError(f"alpha must be in (0, 1), got {alpha}")

    t_n, m_n = mat.shape
    names = tuple(model_names) if model_names is not None else tuple(f"M{i}" for i in range(m_n))
    if len(names) != m_n:
        raise ValueError("model_names length must match number of columns")

    boot = whole_date_stationary_bootstrap(
        t_n, n_boot=n_boot, avg_block_len=avg_block_len, horizon_floor=horizon_floor, seed=seed
    )
    paths = boot.indices  # (B, T)

    # Precompute bootstrap mean losses for each model: shape (B, M)
    boot_model_means = np.empty((n_boot, m_n), dtype=np.float64)
    for j in range(m_n):
        boot_model_means[:, j] = np.mean(mat[:, j][paths], axis=1)
    obs_model_means = np.mean(mat, axis=0)

    active = list(range(m_n))
    eliminated: list[int] = []
    p_mcs = [1.0] * m_n
    prev_p = 0.0

    while len(active) > 1:
        sub_obs = obs_model_means[active]
        d_i_dot = sub_obs - float(np.mean(sub_obs))

        sub_boot = boot_model_means[:, active]
        d_boot_i_dot = sub_boot - np.mean(sub_boot, axis=1, keepdims=True)
        centered_boot = d_boot_i_dot - d_i_dot[None, :]
        se_i = np.std(centered_boot, axis=0, ddof=1)

        valid_se = se_i > 1e-12
        if not np.any(valid_se):
            # All remaining models have identical loss paths -> equivalent, p = 1.0
            for idx in active:
                p_mcs[idx] = 1.0
            break

        t_obs_vec = np.where(valid_se, d_i_dot / np.where(valid_se, se_i, 1.0), -np.inf)
        worst_pos = int(np.argmax(t_obs_vec))
        t_max_obs = float(t_obs_vec[worst_pos])

        t_boot_mat = np.where(valid_se[None, :], centered_boot / np.where(valid_se[None, :], se_i[None, :], 1.0), -np.inf)
        t_max_boot = np.max(t_boot_mat, axis=1)
        cnt = int(np.sum(t_max_boot >= t_max_obs))
        raw_p = float((1 + cnt) / float(n_boot + 1))
        step_p = min(1.0, max(prev_p, raw_p))
        prev_p = step_p

        elim_idx = active.pop(worst_pos)
        eliminated.append(elim_idx)
        p_mcs[elim_idx] = step_p

    included_idx = tuple(i for i in range(m_n) if p_mcs[i] >= alpha)
    if not included_idx:
        best_surv = int(np.argmax(p_mcs))
        included_idx = (best_surv,)

    return ModelConfidenceSetResult(
        included_indices=included_idx,
        included_names=tuple(names[i] for i in included_idx),
        eliminated_order=tuple(eliminated),
        p_values={names[i]: float(p_mcs[i]) for i in range(m_n)},
        p_values_by_index=tuple(float(x) for x in p_mcs),
        alpha=alpha,
        n_boot=n_boot,
        effective_block_len=boot.effective_block_len,
        seed=seed,
    )


def clark_west_nested_test(
    errors_restricted: Sequence[float] | np.ndarray,
    errors_unrestricted: Sequence[float] | np.ndarray,
    preds_restricted: Sequence[float] | np.ndarray,
    preds_unrestricted: Sequence[float] | np.ndarray,
    *,
    max_lag: int | None = None,
) -> ClarkWestResult:
    """Clark & West (2007) MSPE-adjusted test for nested models with Newey-West HAC SE."""
    e1 = np.asarray(errors_restricted, dtype=np.float64).ravel()
    e2 = np.asarray(errors_unrestricted, dtype=np.float64).ravel()
    y1 = np.asarray(preds_restricted, dtype=np.float64).ravel()
    y2 = np.asarray(preds_unrestricted, dtype=np.float64).ravel()
    if not (e1.size == e2.size == y1.size == y2.size):
        raise ValueError("All four input vectors must have identical length")
    if e1.size < 2 or not (
        np.all(np.isfinite(e1)) and np.all(np.isfinite(e2)) and np.all(np.isfinite(y1)) and np.all(np.isfinite(y2))
    ):
        return ClarkWestResult(
            mean_adjusted_diff=math.nan,
            se_hac=math.nan,
            t_stat=math.nan,
            p_value_one_sided=math.nan,
            n_obs=int(e1.size),
            max_lag=0 if max_lag is None else int(max_lag),
        )

    f_t = (e1 * e1) - ((e2 * e2) - (y1 - y2) * (y1 - y2))
    nw = newey_west_se(f_t, max_lag=max_lag)
    return ClarkWestResult(
        mean_adjusted_diff=nw.mean,
        se_hac=nw.se,
        t_stat=nw.t_stat,
        p_value_one_sided=nw.p_value_greater,
        n_obs=nw.n_obs,
        max_lag=nw.max_lag,
    )


def _step_up_fdr(
    p_values: Sequence[float | None],
    *,
    alpha: float,
    harmonic_factor: bool,
) -> tuple[tuple[float | None, ...], tuple[bool, ...]]:
    if not (0.0 < alpha <= 1.0):
        raise ValueError(f"alpha must be in (0, 1], got {alpha}")
    valid: list[tuple[int, float]] = []
    for idx, p in enumerate(p_values):
        if p is not None and not isinstance(p, bool) and math.isfinite(float(p)):
            valid.append((idx, max(0.0, min(1.0, float(p)))))

    out_q: list[float | None] = [None] * len(p_values)
    m = len(valid)
    if m == 0:
        return tuple(out_q), tuple(False for _ in p_values)

    c_m = math.fsum(1.0 / float(k) for k in range(1, m + 1)) if harmonic_factor else 1.0
    valid.sort(key=lambda pair: pair[1])
    q_sorted = [0.0] * m
    running_min = 1.0
    for rank_0 in range(m - 1, -1, -1):
        rank_1 = rank_0 + 1
        raw_q = valid[rank_0][1] * float(m) * c_m / float(rank_1)
        running_min = min(running_min, raw_q, 1.0)
        q_sorted[rank_0] = running_min

    # Preserve exact equality across ties
    i = m - 1
    while i >= 0:
        p_cur = valid[i][1]
        j = i
        while j > 0 and math.isclose(valid[j - 1][1], p_cur, rel_tol=0.0, abs_tol=1e-15):
            j -= 1
        shared_q = min(q_sorted[k] for k in range(j, i + 1))
        for k in range(j, i + 1):
            out_q[valid[k][0]] = shared_q
        i = j - 1

    rejected = tuple(q is not None and q <= alpha for q in out_q)
    return tuple(out_q), rejected


def bh_fdr_adjust(p_values: Sequence[float | None], *, alpha: float = 0.05) -> FdrAdjustmentResult:
    """Benjamini-Hochberg FDR adjustment tagged ``EXPLORATORY_SCREENING_ONLY``."""
    qs, rej = _step_up_fdr(p_values, alpha=alpha, harmonic_factor=False)
    return FdrAdjustmentResult(method="BENJAMINI_HOCHBERG", alpha=alpha, q_values=qs, rejected=rej)


def by_fdr_adjust(p_values: Sequence[float | None], *, alpha: float = 0.05) -> FdrAdjustmentResult:
    """Benjamini-Yekutieli FDR adjustment under arbitrary dependence (``EXPLORATORY_SCREENING_ONLY``)."""
    qs, rej = _step_up_fdr(p_values, alpha=alpha, harmonic_factor=True)
    return FdrAdjustmentResult(method="BENJAMINI_YEKUTIELI", alpha=alpha, q_values=qs, rejected=rej)


def prospective_power_and_mde(
    *,
    n_obs: int,
    sigma: float,
    mre: float,
    alpha: float = 0.05,
    target_power: float = 0.80,
    min_power_gate: float = 0.60,
    n_hypotheses: int = 1,
    effective_n_multiplier: float = 1.0,
    two_sided: bool = False,
    observed_effect: float | None = None,
) -> ProspectivePowerResult:
    """Prospective statistical power and Minimum Detectable Effect (MDE).

    Strictly forbids retrospective / post-hoc power: passing ``observed_effect`` raises ``ValueError``.
    Sets ``underpowered_block = True`` whenever ``power_at_mre < min_power_gate`` (default ``0.60``).
    """
    if observed_effect is not None:
        raise ValueError(
            "RETROSPECTIVE_POST_HOC_POWER_FORBIDDEN: power must be evaluated prospectively "
            "using pre-registered MRE and ex-ante sigma, never observed sample effect."
        )
    if n_obs < 2:
        raise ValueError(f"n_obs must be >= 2, got {n_obs}")
    if not (math.isfinite(sigma) and sigma > 0.0):
        raise ValueError(f"sigma must be finite > 0, got {sigma!r}")
    if not (math.isfinite(mre) and mre > 0.0):
        raise ValueError(f"mre (Minimum Relevant Effect) must be finite > 0, got {mre!r}")
    if not (0.0 < alpha < 1.0) or not (0.0 < target_power < 1.0) or not (0.0 < min_power_gate <= 1.0):
        raise ValueError("alpha, target_power, and min_power_gate must lie in (0, 1)")
    if n_hypotheses < 1:
        raise ValueError("n_hypotheses must be >= 1")
    if not (math.isfinite(effective_n_multiplier) and effective_n_multiplier >= 1.0):
        raise ValueError("effective_n_multiplier must be >= 1.0")

    eff_n = float(n_obs) / float(effective_n_multiplier)
    alpha_eff = alpha / float(n_hypotheses)
    z_alpha = float(norm.ppf(1.0 - (alpha_eff / 2.0 if two_sided else alpha_eff)))
    z_beta = float(norm.ppf(target_power))

    se = sigma / math.sqrt(eff_n)
    ncp = mre / se
    if two_sided:
        power_at_mre = float((1.0 - ndtr(z_alpha - ncp)) + ndtr(-z_alpha - ncp))
    else:
        power_at_mre = float(1.0 - ndtr(z_alpha - ncp))

    mde = float((z_alpha + z_beta) * se)
    req_n = int(math.ceil((((z_alpha + z_beta) * sigma / mre) ** 2) * float(effective_n_multiplier)))
    underpowered = power_at_mre < min_power_gate

    return ProspectivePowerResult(
        n_obs=int(n_obs),
        effective_n=eff_n,
        sigma=float(sigma),
        mre=float(mre),
        alpha=float(alpha),
        alpha_effective=float(alpha_eff),
        target_power=float(target_power),
        min_power_gate=float(min_power_gate),
        power_at_mre=power_at_mre,
        mde_at_target_power=mde,
        required_n_for_target_power=req_n,
        underpowered_block=underpowered,
    )


def cusum_drift_monitor(
    series: Sequence[float] | np.ndarray,
    *,
    target_mean: float = 0.0,
    sigma: float | None = None,
    allowance_k: float = 0.5,
    threshold_h: float = 5.0,
) -> CusumDriftResult:
    """Two-sided Page tabular CUSUM drift detector on standardized monitoring residuals."""
    arr = np.asarray(series, dtype=np.float64).ravel()
    if arr.size == 0 or not np.all(np.isfinite(arr)):
        raise ValueError("series must be non-empty and strictly finite")
    if not (math.isfinite(allowance_k) and allowance_k >= 0.0 and math.isfinite(threshold_h) and threshold_h > 0.0):
        raise ValueError("allowance_k >= 0 and threshold_h > 0 required")

    if sigma is None:
        if arr.size < 2:
            raise ValueError("Need >= 2 observations to estimate sigma when not supplied")
        sig = float(np.std(arr, ddof=1))
    else:
        sig = float(sigma)
    if not (math.isfinite(sig) and sig > 1e-12):
        raise ValueError(f"sigma must be finite > 0, got {sig!r}")

    s_pos = np.zeros(arr.size, dtype=np.float64)
    s_neg = np.zeros(arr.size, dtype=np.float64)
    first_alarm: int | None = None
    direction: Literal["NONE", "POSITIVE", "NEGATIVE"] = "NONE"

    sp = 0.0
    sn = 0.0
    for i in range(arr.size):
        z = (float(arr[i]) - target_mean) / sig
        sp = max(0.0, sp + z - allowance_k)
        sn = max(0.0, sn - z - allowance_k)
        s_pos[i] = sp
        s_neg[i] = sn
        if first_alarm is None and (sp > threshold_h or sn > threshold_h):
            first_alarm = i
            direction = "POSITIVE" if sp >= sn else "NEGATIVE"

    return CusumDriftResult(
        alarm_triggered=first_alarm is not None,
        first_alarm_index=first_alarm,
        alarm_direction=direction,
        max_pos_cusum=float(np.max(s_pos)),
        max_neg_cusum=float(np.max(s_neg)),
        s_pos=tuple(float(x) for x in s_pos),
        s_neg=tuple(float(x) for x in s_neg),
        sigma_used=sig,
        allowance_k=float(allowance_k),
        threshold_h=float(threshold_h),
    )
