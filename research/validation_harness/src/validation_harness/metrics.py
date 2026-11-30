"""DR-7 Proper Scoring Rules, Murphy Decomposition, Selective Prediction, and Decision Gate.

Implements:
- ``log_loss``
- ``brier_score`` and exact ``murphy_brier_decomposition`` (``Brier = Reliability - Resolution + Uncertainty``)
- ``qlike_loss`` and ``variance_mse``
- ``selective_prediction_metrics`` (``aurc``, ``e_aurc``, ``total_utility = coverage * conditional_utility``)
- ``propose_reproducible_decision`` (deterministic DR-7 promotion gate with canonical SHA-256)
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Literal, Sequence

import numpy as np

from validation_harness.inference import ProspectivePowerResult
from validation_harness.manifest import ExperimentManifest, compute_report_sha256

DecisionVerdict = Literal[
    "IMPLEMENT_CANDIDATE",
    "CONTEXT_ONLY",
    "REJECT",
    "INCONCLUSIVE",
    "BLOCKED_EXPLORATORY",
    "BLOCKED_UNDERPOWERED",
    "BLOCKED_CAUSALITY_OR_PIT_FAILURE",
    "BLOCKED_NEGATIVE_CONTROL_CONTAMINATION",
]


@dataclass(frozen=True)
class MurphyBrierDecomposition:
    brier_score: float
    reliability: float
    resolution: float
    uncertainty: float
    identity_residual: float
    brier_skill_score: float
    base_rate: float
    n_obs: int
    n_groups: int


@dataclass(frozen=True)
class SelectivePredictionMetrics:
    aurc: float
    optimal_aurc: float
    e_aurc: float
    full_coverage_risk: float
    coverage: float
    abstention_rate: float
    conditional_utility: float
    total_utility: float
    coverage_curve: tuple[float, ...]
    risk_curve: tuple[float, ...]
    n_obs: int
    n_selected: int


@dataclass(frozen=True)
class ReproducibleDecision:
    decision: DecisionVerdict
    implement_authorized: bool
    experiment_id: str
    phase: str
    manifest_sha256: str
    reasons: tuple[str, ...]
    criteria: dict[str, Any]
    decision_sha256: str


def _validate_binary_probs(
    y_true: Sequence[float | int] | np.ndarray,
    y_prob: Sequence[float] | np.ndarray,
) -> tuple[np.ndarray, np.ndarray] | None:
    y = np.asarray(y_true, dtype=np.float64).ravel()
    p = np.asarray(y_prob, dtype=np.float64).ravel()
    if y.size == 0 or y.size != p.size:
        return None
    if not (np.all(np.isfinite(y)) and np.all(np.isfinite(p))):
        return None
    if not np.all((y == 0.0) | (y == 1.0)):
        return None
    if np.any((p < 0.0) | (p > 1.0)):
        return None
    return y, p


def log_loss(
    y_true: Sequence[float | int] | np.ndarray,
    y_prob: Sequence[float] | np.ndarray,
    *,
    eps: float = 1e-15,
) -> float:
    """Binary cross-entropy (proper scoring rule); returns ``math.nan`` on invalid/empty inputs."""
    checked = _validate_binary_probs(y_true, y_prob)
    if checked is None or not (math.isfinite(eps) and 0.0 < eps < 0.5):
        return math.nan
    y, p = checked
    p_clip = np.clip(p, eps, 1.0 - eps)
    return float(-np.mean(y * np.log(p_clip) + (1.0 - y) * np.log(1.0 - p_clip)))


def brier_score(
    y_true: Sequence[float | int] | np.ndarray,
    y_prob: Sequence[float] | np.ndarray,
) -> float:
    """Brier score ``mean((p - y)^2)``; returns ``math.nan`` on invalid/empty inputs."""
    checked = _validate_binary_probs(y_true, y_prob)
    if checked is None:
        return math.nan
    y, p = checked
    diff = p - y
    return float(np.mean(diff * diff))


def murphy_brier_decomposition(
    y_true: Sequence[float | int] | np.ndarray,
    y_prob: Sequence[float] | np.ndarray,
    *,
    round_decimals: int | None = None,
) -> MurphyBrierDecomposition:
    """Exact Murphy (1973) Brier decomposition: ``Brier = Reliability - Resolution + Uncertainty``.

    When ``round_decimals`` is ``None``, groups by exact unique probability forecasts so the
    algebraic identity holds to floating-point machine precision (``<= 1e-15 << 1e-12``).
    """
    checked = _validate_binary_probs(y_true, y_prob)
    if checked is None:
        return MurphyBrierDecomposition(
            brier_score=math.nan,
            reliability=math.nan,
            resolution=math.nan,
            uncertainty=math.nan,
            identity_residual=math.nan,
            brier_skill_score=math.nan,
            base_rate=math.nan,
            n_obs=0,
            n_groups=0,
        )

    y, p = checked
    if round_decimals is not None:
        p = np.round(p, int(round_decimals))

    n = int(y.size)
    bs = float(np.mean((p - y) ** 2))
    o_bar = float(np.mean(y))
    unc = o_bar * (1.0 - o_bar)

    unique_p, inv = np.unique(p, return_inverse=True)
    rel_sum = 0.0
    res_sum = 0.0
    for k_idx, f_k in enumerate(unique_p):
        mask = inv == k_idx
        n_k = int(np.sum(mask))
        o_k = float(np.mean(y[mask]))
        rel_sum += float(n_k) * ((float(f_k) - o_k) ** 2)
        res_sum += float(n_k) * ((o_k - o_bar) ** 2)

    rel = rel_sum / float(n)
    res = res_sum / float(n)
    residual = abs(bs - (rel - res + unc))
    bss = (1.0 - bs / unc) if unc > 0.0 else math.nan

    return MurphyBrierDecomposition(
        brier_score=bs,
        reliability=rel,
        resolution=res,
        uncertainty=unc,
        identity_residual=residual,
        brier_skill_score=bss,
        base_rate=o_bar,
        n_obs=n,
        n_groups=int(unique_p.size),
    )


def qlike_loss(
    realized_var: Sequence[float] | np.ndarray,
    forecast_var: Sequence[float] | np.ndarray,
) -> float:
    """Patton (2011) normalized QLIKE loss ``mean(r/f - ln(r/f) - 1) >= 0`` for strictly positive variances."""
    rv = np.asarray(realized_var, dtype=np.float64).ravel()
    fv = np.asarray(forecast_var, dtype=np.float64).ravel()
    if rv.size == 0 or rv.size != fv.size:
        return math.nan
    if not (np.all(np.isfinite(rv)) and np.all(np.isfinite(fv))):
        return math.nan
    if np.any(rv <= 0.0) or np.any(fv <= 0.0):
        return math.nan
    ratio = rv / fv
    return float(np.mean(ratio - np.log(ratio) - 1.0))


def variance_mse(
    realized_var: Sequence[float] | np.ndarray,
    forecast_var: Sequence[float] | np.ndarray,
) -> float:
    """Mean squared error for variance forecasts; returns ``math.nan`` on invalid/empty inputs."""
    rv = np.asarray(realized_var, dtype=np.float64).ravel()
    fv = np.asarray(forecast_var, dtype=np.float64).ravel()
    if rv.size == 0 or rv.size != fv.size:
        return math.nan
    if not (np.all(np.isfinite(rv)) and np.all(np.isfinite(fv))):
        return math.nan
    diff = rv - fv
    return float(np.mean(diff * diff))


def selective_prediction_metrics(
    losses: Sequence[float] | np.ndarray,
    confidences: Sequence[float] | np.ndarray,
    *,
    utilities: Sequence[float] | np.ndarray | None = None,
    abstention_mask: Sequence[bool] | np.ndarray | None = None,
    confidence_threshold: float | None = None,
) -> SelectivePredictionMetrics:
    """Selective prediction evaluation: AURC, E-AURC, and total utility ``coverage * conditional_utility``.

    Penalizes excessive abstention via ``total_utility = coverage * conditional_utility`` so cherry-picking
    a tiny fraction of observations cannot inflate net portfolio utility.
    """
    loss_arr = np.asarray(losses, dtype=np.float64).ravel()
    conf_arr = np.asarray(confidences, dtype=np.float64).ravel()
    if loss_arr.size == 0 or loss_arr.size != conf_arr.size:
        return SelectivePredictionMetrics(
            aurc=math.nan,
            optimal_aurc=math.nan,
            e_aurc=math.nan,
            full_coverage_risk=math.nan,
            coverage=math.nan,
            abstention_rate=math.nan,
            conditional_utility=math.nan,
            total_utility=math.nan,
            coverage_curve=(),
            risk_curve=(),
            n_obs=0,
            n_selected=0,
        )
    if not (np.all(np.isfinite(loss_arr)) and np.all(np.isfinite(conf_arr))):
        return SelectivePredictionMetrics(
            aurc=math.nan,
            optimal_aurc=math.nan,
            e_aurc=math.nan,
            full_coverage_risk=math.nan,
            coverage=math.nan,
            abstention_rate=math.nan,
            conditional_utility=math.nan,
            total_utility=math.nan,
            coverage_curve=(),
            risk_curve=(),
            n_obs=int(loss_arr.size),
            n_selected=0,
        )

    n = int(loss_arr.size)
    if utilities is not None:
        util_arr = np.asarray(utilities, dtype=np.float64).ravel()
        if util_arr.size != n or not np.all(np.isfinite(util_arr)):
            raise ValueError("utilities must be finite and have the same length as losses")
    else:
        util_arr = -loss_arr

    # Order by descending confidence (average loss within tied confidence groups for order invariance)
    order_desc = np.argsort(-conf_arr, kind="mergesort")
    sorted_conf = conf_arr[order_desc]
    sorted_loss = loss_arr[order_desc].copy()
    i = 0
    while i < n:
        j = i
        while j + 1 < n and sorted_conf[j + 1] == sorted_conf[i]:
            j += 1
        if j > i:
            sorted_loss[i : j + 1] = float(np.mean(sorted_loss[i : j + 1]))
        i = j + 1

    ks = np.arange(1, n + 1, dtype=np.float64)
    risk_curve = np.cumsum(sorted_loss) / ks
    cov_curve = ks / float(n)
    aurc = float(np.mean(risk_curve))

    # Oracle optimal ordering (ascending loss)
    opt_loss = np.sort(loss_arr)
    opt_aurc = float(np.mean(np.cumsum(opt_loss) / ks))
    e_aurc = float(max(0.0, aurc - opt_aurc))

    if abstention_mask is not None:
        ab_mask = np.asarray(abstention_mask, dtype=bool).ravel()
        if ab_mask.size != n:
            raise ValueError("abstention_mask length must match losses")
        selected = ~ab_mask
    elif confidence_threshold is not None:
        selected = conf_arr >= float(confidence_threshold)
    else:
        selected = np.ones(n, dtype=bool)

    n_sel = int(np.sum(selected))
    coverage = float(n_sel) / float(n)
    abstention_rate = 1.0 - coverage
    if n_sel == 0:
        cond_util = math.nan
        total_util = 0.0
    else:
        cond_util = float(np.mean(util_arr[selected]))
        total_util = float(coverage * cond_util)

    return SelectivePredictionMetrics(
        aurc=aurc,
        optimal_aurc=opt_aurc,
        e_aurc=e_aurc,
        full_coverage_risk=float(np.mean(loss_arr)),
        coverage=coverage,
        abstention_rate=abstention_rate,
        conditional_utility=cond_util,
        total_utility=total_util,
        coverage_curve=tuple(float(x) for x in cov_curve),
        risk_curve=tuple(float(x) for x in risk_curve),
        n_obs=n,
        n_selected=n_sel,
    )


def propose_reproducible_decision(
    *,
    manifest: ExperimentManifest,
    fwer_p_value: float | None,
    effect_size: float | None,
    alpha: float = 0.05,
    min_effect_size: float = 0.0,
    power_result: ProspectivePowerResult | None = None,
    pit_valid: bool = True,
    dag_valid: bool = True,
    truncation_passed: bool = True,
    negative_controls_passed: bool = True,
    placebo_unmatched_rate: float | None = None,
    max_unmatched_rate: float = 0.15,
    oos_positive_fold_ratio: float | None = None,
    min_oos_positive_fold_ratio: float = 0.60,
    total_utility: float | None = None,
    min_total_utility: float | None = None,
    allow_retrospective_exploratory: bool = False,
) -> ReproducibleDecision:
    """Deterministic DR-7 promotion gate combining causality, power, multiplicity, and utility."""
    manifest_sha = manifest.canonical_sha256()
    reasons: list[str] = []

    unmatched_excessive = placebo_unmatched_rate is not None and (
        not math.isfinite(placebo_unmatched_rate) or placebo_unmatched_rate > max_unmatched_rate
    )
    underpowered = power_result is not None and power_result.underpowered_block
    is_exploratory = manifest.phase == "EXPLORATORY" or allow_retrospective_exploratory

    fwer_finite = fwer_p_value is not None and math.isfinite(fwer_p_value)
    eff_finite = effect_size is not None and math.isfinite(effect_size)
    fwer_pass = fwer_finite and float(fwer_p_value) <= alpha  # type: ignore[arg-type]
    eff_pass = eff_finite and float(effect_size) > min_effect_size  # type: ignore[arg-type]
    wf_pass = (
        True
        if oos_positive_fold_ratio is None
        else (math.isfinite(oos_positive_fold_ratio) and oos_positive_fold_ratio >= min_oos_positive_fold_ratio)
    )
    util_pass = (
        True
        if (total_utility is None or min_total_utility is None)
        else (math.isfinite(total_utility) and total_utility > min_total_utility)
    )

    decision: DecisionVerdict
    implement_authorized = False

    if not (pit_valid and dag_valid and truncation_passed):
        decision = "BLOCKED_CAUSALITY_OR_PIT_FAILURE"
        if not pit_valid:
            reasons.append("PIT_INVARIANTS_FAILED")
        if not dag_valid:
            reasons.append("FEATURE_DAG_INVALID")
        if not truncation_passed:
            reasons.append("CAUSAL_TRUNCATION_TEST_FAILED")
    elif not negative_controls_passed:
        decision = "BLOCKED_NEGATIVE_CONTROL_CONTAMINATION"
        reasons.append("NEGATIVE_CONTROL_CONTAMINATION")
    elif is_exploratory:
        decision = "BLOCKED_EXPLORATORY"
        if manifest.phase == "EXPLORATORY":
            reasons.append("MANIFEST_PHASE_IS_EXPLORATORY")
        if allow_retrospective_exploratory:
            reasons.append("RETROSPECTIVE_EXPLORATORY_MODE_FORBIDS_IMPLEMENT_CANDIDATE")
    elif unmatched_excessive:
        decision = "INCONCLUSIVE"
        reasons.append("EXCESSIVE_UNMATCHED_PLACEBO_RATE")
    elif underpowered:
        decision = "BLOCKED_UNDERPOWERED"
        reasons.append("PROSPECTIVE_POWER_BELOW_GATE")
    elif not (fwer_finite and eff_finite):
        decision = "INCONCLUSIVE"
        reasons.append("MISSING_OR_NON_FINITE_INFERENCE_METRICS")
    elif fwer_pass and eff_pass and wf_pass and util_pass:
        decision = "IMPLEMENT_CANDIDATE"
        implement_authorized = True
        reasons.append("ALL_CONFIRMATORY_GATES_PASSED")
    elif eff_pass and float(fwer_p_value) <= 0.15:  # type: ignore[arg-type]
        decision = "CONTEXT_ONLY"
        reasons.append("SUGGESTIVE_EVIDENCE_BELOW_CONFIRMATORY_THRESHOLD")
    else:
        decision = "REJECT"
        reasons.append("NO_CONFIRMATORY_EDGE")

    criteria: dict[str, Any] = {
        "pit_valid": bool(pit_valid),
        "dag_valid": bool(dag_valid),
        "truncation_passed": bool(truncation_passed),
        "negative_controls_passed": bool(negative_controls_passed),
        "is_exploratory": bool(is_exploratory),
        "unmatched_excessive": bool(unmatched_excessive),
        "underpowered_block": bool(underpowered),
        "fwer_p_value": fwer_p_value,
        "fwer_pass": bool(fwer_pass),
        "effect_size": effect_size,
        "effect_pass": bool(eff_pass),
        "wf_pass": bool(wf_pass),
        "util_pass": bool(util_pass),
    }

    digest_payload = {
        "decision": decision,
        "implement_authorized": implement_authorized,
        "experiment_id": manifest.experiment_id,
        "phase": manifest.phase,
        "manifest_sha256": manifest_sha,
        "reasons": reasons,
        "criteria": criteria,
    }
    decision_sha = compute_report_sha256(digest_payload)

    return ReproducibleDecision(
        decision=decision,
        implement_authorized=implement_authorized,
        experiment_id=manifest.experiment_id,
        phase=manifest.phase,
        manifest_sha256=manifest_sha,
        reasons=tuple(reasons),
        criteria=criteria,
        decision_sha256=decision_sha,
    )
