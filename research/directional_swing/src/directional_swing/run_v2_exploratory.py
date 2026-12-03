"""F3-8 DR-3 v2 Exploratory CLI Runner, 64-Hypothesis Multiplicity Inference, Power/MDE & Reports.

CLI usage:
    python -m directional_swing.run_v2_exploratory \\
        --manifest research/directional_swing/manifests/dr3_v2_exploratory_manifest.json \\
        --report-dir research/directional_swing/reports

Programmatic usage:
    from directional_swing.run_v2_exploratory import run_v2_exploratory

Strictly enforces:
- Exploratory governance barrier: ``phase == "EXPLORATORY"``, ``owner_engine == "DR-3"``,
  ``implement_authorized = False`` ALWAYS, ``used_sealed_holdout = False`` ALWAYS,
  ``is_holdout_consumed = False`` ALWAYS.
- Immutable DR-7 20-field ``ExperimentManifest`` + dual SHA-256 seals via
  ``load_dr3_v2_exploratory_manifest(..., require_seals=True)``.
- Kahn DAG verification via ``verify_dr3_v2_feature_dag()``.
- Strict PIT invariants & sealed-holdout barrier proving ``0`` bars from
  ``2026-05-28 .. 2026-11-24`` across OHLCV, ``SPY``, splits, and ORATS IV30
  (``orats_iv30_rows_loaded == 0``).
- Joint symbol + ``SPY`` causal truncation & future-perturbation audit
  (``max_abs_diff == 0.0``, ``>= 10`` real symbols on full universe including active
  and delisted tickers).
- 4 chronological nested purged & embargoed OOS folds (``train -> cal -> test``,
  ``embargo_bars = 15 >= H``, ``zero_label_overlap == True``) across
  ``EXCESS_SIMPLE`` & ``BETA_HEDGED`` x ``US_FULL_EX_SPY`` (43 symbols) &
  ``ADR_DUAL`` (12 ADRs) x ``H in {2, 5, 10, 15}`` = 16 evaluated cells, plus
  ``BYMA_LITE`` documented honestly as ``DATA_UNAVAILABLE`` (zero synthetic fabrication).
- Exact Murphy Brier decomposition (``identity_residual <= 1e-12``), proper LogLoss,
  selective abstention (``tau in {0.00, 0.03, 0.05}``) & net excess returns
  (``-10 bps`` US / ``-20 bps`` ADR), HAC Newey-West SE, whole-date stationary bootstrap,
  synchronized 2D circular-shift null (``p >= 1 / (n_shifts + 1)``), 7-model 95% MCS,
  and full 64-hypothesis Romano-Wolf stepdown & Hansen SPA (``SPA_l / SPA_c / SPA_u``)
  against ``CONST_050``, ``CAUSAL_BASE_RATE``, and ``SIMPLE_RS_SPY_1F``.
- Prospective Power & MDE feasibility diagnostics via ``prospective_power_and_mde``
  (NEVER passing ``observed_effect``) for ``M in {1, 2, 4, 8}`` at walk-forward scale
  (``T_oos``) and sealed holdout scale (``T = 126``) for power ``0.80`` and ``0.60``.
- Deterministic strict JSON (``allow_nan=False``, ``sort_keys=True``, canonical
  ``report_sha256``, zero secrets, zero absolute local paths) + comprehensive Markdown report.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import re
import sys
from typing import Any, Callable, Mapping, Sequence

import numpy as np

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    ExperimentRegistry,
    HansenSpaResult,
    ManifestValidationError,
    ModelConfidenceSetResult,
    compute_report_sha256,
    hansen_spa_test,
    model_confidence_set,
    murphy_brier_decomposition,
    newey_west_se,
    propose_reproducible_decision,
    prospective_power_and_mde,
    romano_wolf_stepdown_pvals,
    sanitize_strict_json,
    synchronized_circular_shift_null,
    whole_date_stationary_bootstrap,
)

from directional_swing.v2_market_neutral import (
    V2_ABSTENTION_TAUS,
    V2_ALL_MODEL_IDS,
    V2_BASELINE_MODEL_IDS,
    V2_CANDIDATE_MODEL_IDS,
    V2_ESTIMANDS,
    V2_FEATURE_IDS,
    V2_GOVERNANCE_META,
    V2_HORIZONS,
    V2_RAW_FEATURE_IDS,
    V2_ROUND_TRIP_COST_BPS,
    V2_TRUNCATION_REQUIRED_SYMBOLS,
    V2_UNIVERSES_ALL,
    V2_UNIVERSES_EVALUATED,
    V2CellEvaluationResult,
    evaluate_v2_cell,
    load_dr3_v2_exploratory_manifest,
    load_v2_market_neutral_dataset,
    make_circular_shift_brier_stat_fn,
    precompute_v2_symbol_bundles,
    run_joint_symbol_spy_truncation_audit,
    verify_dr3_v2_feature_dag,
)

# Scale daily Brier losses/differentials by 1e4 strictly when calling scale-invariant
# hypothesis tests (NW, Romano-Wolf, Hansen SPA, MCS) so small calibrated probability
# differences never underflow validation_harness's 1e-12 / 1e-24 variance guards.
# All reported Brier scores, BSS, and differentials remain in natural probability^2 / BSS units.
BRIER_TEST_SCALE: float = 1e4
SEALED_HOLDOUT_SESSIONS_NOMINAL: int = 126
DEFAULT_POWER_FAMILY_SIZES: tuple[int, ...] = (1, 2, 4, 8)
DEFAULT_MRE_BSS: float = 0.005
DEFAULT_MRE_BRIER: float = 0.00125

# Blocks secrets and any absolute local filesystem paths (Windows drive paths & Unix home dirs)
# while avoiding false positives on URLs or colon-delimited cell keys like US_FULL_EX_SPY:H5.
SECRET_AND_LOCAL_PATH_RE = re.compile(
    r"(?:api[_-]?key|secret|password|bearer\s+[a-z0-9]|(?<![a-z0-9_])[a-z]:[\\/]|/home/|/users/)",
    re.IGNORECASE,
)

# Verified historical F3-3 DR-3 v1 empirical baseline numbers (from frozen dr3_empirical_v1_report.json)
# strictly for read-only scientific contrast (raw directional target vs v2 market-neutral targets).
_V1_REFERENCE_BY_UNI_H: Mapping[tuple[str, int], Mapping[str, float]] = {
    ("US_FULL_EX_SPY", 2): {
        "v1_universe": 0.0,
        "base_rate": 0.54772,
        "brier": 0.27285,
        "bss_vs_050": -0.09140,
        "uncertainty": 0.24772,
        "reliability": 0.02587,
        "resolution": 0.00073,
        "drift_net_bps": 17.52,
    },
    ("US_FULL_EX_SPY", 5): {
        "v1_universe": 0.0,
        "base_rate": 0.56108,
        "brier": 0.27249,
        "bss_vs_050": -0.08996,
        "uncertainty": 0.24627,
        "reliability": 0.02719,
        "resolution": 0.00096,
        "drift_net_bps": 66.17,
    },
    ("US_FULL_EX_SPY", 10): {
        "v1_universe": 0.0,
        "base_rate": 0.58123,
        "brier": 0.27025,
        "bss_vs_050": -0.08102,
        "uncertainty": 0.24340,
        "reliability": 0.02766,
        "resolution": 0.00080,
        "drift_net_bps": 91.39,
    },
    ("US_FULL_EX_SPY", 15): {
        "v1_universe": 0.0,
        "base_rate": 0.59832,
        "brier": 0.26706,
        "bss_vs_050": -0.06822,
        "uncertainty": 0.24033,
        "reliability": 0.02789,
        "resolution": 0.00117,
        "drift_net_bps": 141.11,
    },
    ("ADR_DUAL", 2): {
        "v1_universe": 1.0,
        "base_rate": 0.51944,
        "brier": 0.27756,
        "bss_vs_050": -0.11024,
        "uncertainty": 0.24962,
        "reliability": 0.02982,
        "resolution": 0.00190,
        "drift_net_bps": 15.30,
    },
    ("ADR_DUAL", 5): {
        "v1_universe": 1.0,
        "base_rate": 0.52434,
        "brier": 0.27608,
        "bss_vs_050": -0.10434,
        "uncertainty": 0.24941,
        "reliability": 0.02936,
        "resolution": 0.00272,
        "drift_net_bps": 46.16,
    },
    ("ADR_DUAL", 10): {
        "v1_universe": 1.0,
        "base_rate": 0.53942,
        "brier": 0.27532,
        "bss_vs_050": -0.10129,
        "uncertainty": 0.24845,
        "reliability": 0.03016,
        "resolution": 0.00336,
        "drift_net_bps": 95.77,
    },
    ("ADR_DUAL", 15): {
        "v1_universe": 1.0,
        "base_rate": 0.54696,
        "brier": 0.27612,
        "bss_vs_050": -0.10449,
        "uncertainty": 0.24779,
        "reliability": 0.03134,
        "resolution": 0.00305,
        "drift_net_bps": 149.37,
    },
}

_V1_REFERENCE_NEFF: Mapping[str, Mapping[str, float]] = {
    "US_FULL_EX_SPY": {"n_eff": 2.055, "n_entropy": 2.530, "max_abs_corr": 0.831, "n_observed_features": 4.0},
    "ADR_DUAL": {"n_eff": 1.922, "n_entropy": 2.350, "max_abs_corr": 0.924, "n_observed_features": 4.0},
}


# ---------------------------------------------------------------------------
# Pure Statistical & Formatting Helpers
# ---------------------------------------------------------------------------


def _fmt(val: Any, fmt_spec: str = ".4f") -> str:
    if val is None or isinstance(val, bool):
        return "—"
    try:
        f = float(val)
    except (TypeError, ValueError):
        return "—"
    if not math.isfinite(f):
        return "—"
    return format(f, fmt_spec)


def _fmt_pct(val: Any, fmt_spec: str = ".1f") -> str:
    if val is None or isinstance(val, bool):
        return "—"
    try:
        f = float(val)
    except (TypeError, ValueError):
        return "—"
    if not math.isfinite(f):
        return "—"
    return f"{format(100.0 * f, fmt_spec)}%"


def _assert_zero_local_paths_or_secrets(text: str, label: str) -> None:
    lower = text.lower()
    if "c:\\dev" in lower or "c:/dev" in lower:
        raise RuntimeError(f"Sanitization breach in {label}: found absolute C:/dev path")
    match = SECRET_AND_LOCAL_PATH_RE.search(text)
    if match is not None:
        raise RuntimeError(
            f"Sanitization breach in {label}: matched forbidden pattern {match.group(0)!r}"
        )


def _scaled_newey_west(
    series: np.ndarray,
    *,
    max_lag: int,
    scale: float = BRIER_TEST_SCALE,
) -> dict[str, Any]:
    """Scale-invariant Bartlett HAC SE returned in natural (unscaled) units."""
    arr = np.asarray(series, dtype=np.float64).ravel()
    nw = newey_west_se(arr * float(scale), max_lag=max_lag)
    mean_raw = float(np.mean(arr)) if (arr.size > 0 and np.all(np.isfinite(arr))) else math.nan
    se_raw = nw.se / float(scale) if math.isfinite(nw.se) else math.nan
    lrv_raw = (
        nw.long_run_variance / float(scale * scale)
        if math.isfinite(nw.long_run_variance)
        else math.nan
    )
    return {
        "mean": mean_raw,
        "se": se_raw,
        "long_run_variance": lrv_raw,
        "t_stat": nw.t_stat,
        "p_value_two_sided": nw.p_value_two_sided,
        "p_value_greater": nw.p_value_greater,
        "n_obs": nw.n_obs,
        "max_lag": nw.max_lag,
    }


def _bootstrap_summary(
    daily_series: np.ndarray,
    boot_indices: np.ndarray,
    *,
    effective_block_len: float,
) -> dict[str, Any]:
    """Whole-date stationary bootstrap SE, 95% CI, and centered plus-one one-sided p-value."""
    arr = np.asarray(daily_series, dtype=np.float64).ravel()
    obs_mean = float(np.mean(arr))
    boot_means = np.mean(arr[boot_indices], axis=1)
    n_b = int(boot_means.size)
    se_boot = float(np.std(boot_means, ddof=1)) if n_b >= 2 else math.nan
    q_lo, q_hi = np.quantile(boot_means, [0.025, 0.975])
    centered = boot_means - obs_mean
    cnt = int(np.sum(centered >= obs_mean))
    p_greater = float((1 + cnt) / float(n_b + 1))
    min_p = 1.0 / float(n_b + 1) - 1e-15
    assert p_greater >= min_p, f"Bootstrap p-value below 1/(B+1): {p_greater} < {min_p}"
    return {
        "mean": obs_mean,
        "se_boot": se_boot,
        "ci95": [float(q_lo), float(q_hi)],
        "mean_bss_equiv": float(4.0 * obs_mean),
        "ci95_bss_equiv": [float(4.0 * q_lo), float(4.0 * q_hi)],
        "p_value_greater": p_greater,
        "n_boot": n_b,
        "effective_block_len": float(effective_block_len),
    }


def _make_baseline_circular_shift_stat_fn(
    present_mask_2d: np.ndarray,
    base_probs_2d: np.ndarray,
    y_true_2d: np.ndarray,
) -> Callable[[np.ndarray, np.ndarray], float]:
    """Build exact whole-date mean Brier-gain statistic vs an arbitrary baseline 2D panel."""
    mask = np.asarray(present_mask_2d, dtype=bool)
    row_counts = np.maximum(1.0, np.sum(mask, axis=1).astype(np.float64))
    y_clean = np.where(mask, np.asarray(y_true_2d, dtype=np.float64), 0.0)
    b_clean = np.where(mask, np.asarray(base_probs_2d, dtype=np.float64), 0.50)
    base_loss_2d = np.where(mask, (b_clean - y_clean) ** 2, 0.0)

    def _stat_fn(shifted_probs_2d: np.ndarray, outcomes_2d: np.ndarray) -> float:
        y_c = np.where(mask, outcomes_2d, 0.0)
        diff = shifted_probs_2d - y_c
        cand_loss = np.where(mask, diff * diff, 0.0)
        gain_cell = np.where(mask, base_loss_2d - cand_loss, 0.0)
        daily_means = np.sum(gain_cell, axis=1) / row_counts
        return float(np.mean(daily_means))

    return _stat_fn


def _safe_spa(
    series_2d_scaled: np.ndarray,
    *,
    n_boot: int,
    horizon_floor: int,
    seed: int,
    hypothesis_names: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Run ``hansen_spa_test`` on scaled loss differentials with degenerate-variance guard."""
    mat = np.asarray(series_2d_scaled, dtype=np.float64)
    if mat.ndim == 1:
        mat = mat[:, None]
    t_n, k_n = mat.shape
    min_p = 1.0 / float(n_boot + 1) - 1e-15

    if t_n < 4 or k_n < 1 or not np.all(np.isfinite(mat)):
        return {
            "evaluated": False,
            "t_stat": 0.0,
            "p_consistent": 1.0,
            "p_lower": 1.0,
            "p_upper": 1.0,
            "best_model_idx": 0,
            "best_hypothesis_name": hypothesis_names[0] if hypothesis_names else None,
            "effective_block_len": float(horizon_floor),
            "n_boot": int(n_boot),
            "reason": "INSUFFICIENT_LENGTH_OR_NON_FINITE",
        }

    has_var = False
    for col_i in range(k_n):
        nw = newey_west_se(mat[:, col_i])
        if math.isfinite(nw.long_run_variance) and nw.long_run_variance > 1e-24:
            if math.sqrt(nw.long_run_variance) > 1e-12:
                has_var = True
                break

    if not has_var:
        return {
            "evaluated": False,
            "t_stat": 0.0,
            "p_consistent": 1.0,
            "p_lower": 1.0,
            "p_upper": 1.0,
            "best_model_idx": 0,
            "best_hypothesis_name": hypothesis_names[0] if hypothesis_names else None,
            "effective_block_len": float(horizon_floor),
            "n_boot": int(n_boot),
            "reason": "DEGENERATE_ZERO_VARIANCE",
        }

    res: HansenSpaResult = hansen_spa_test(
        mat,
        n_boot=n_boot,
        horizon_floor=horizon_floor,
        seed=seed,
        center_mode="consistent",
    )
    assert res.p_lower >= min_p and res.p_consistent >= min_p and res.p_upper >= min_p
    assert res.p_lower <= res.p_consistent + 1e-12
    assert res.p_consistent <= res.p_upper + 1e-12
    assert res.p_upper <= 1.0 + 1e-12
    return {
        "evaluated": True,
        "t_stat": float(res.t_stat),
        "p_consistent": float(res.p_consistent),
        "p_lower": float(res.p_lower),
        "p_upper": float(res.p_upper),
        "best_model_idx": int(res.best_model_idx),
        "best_hypothesis_name": (
            str(hypothesis_names[res.best_model_idx])
            if (hypothesis_names is not None and 0 <= res.best_model_idx < len(hypothesis_names))
            else None
        ),
        "effective_block_len": float(res.effective_block_len),
        "n_boot": int(res.n_boot),
    }


def _clean_rw_result(
    rw_res: Any,
    *,
    min_p_bound: float,
) -> dict[str, Any]:
    """Validate Romano-Wolf stepdown monotonicity, p-value floor, and degenerate columns."""
    raw_out: dict[str, float] = {}
    adj_out: dict[str, float] = {}
    t_out: dict[str, float | None] = {}
    degenerate: list[str] = []

    for hk in rw_res.names:
        raw_v = float(rw_res.raw_p_values[hk])
        adj_v = float(rw_res.adjusted_p_values[hk])
        t_v = float(rw_res.observed_t_stats[hk])
        if not (math.isfinite(raw_v) and math.isfinite(adj_v) and math.isfinite(t_v)):
            degenerate.append(str(hk))
            raw_out[str(hk)] = 1.0
            adj_out[str(hk)] = 1.0
            t_out[str(hk)] = None
        else:
            assert raw_v >= min_p_bound, f"RW raw p-value below floor: {hk}={raw_v}"
            assert adj_v >= min_p_bound, f"RW adj p-value below floor: {hk}={adj_v}"
            assert adj_v + 1e-12 >= raw_v, f"RW adj < raw: {hk}: {adj_v} < {raw_v}"
            raw_out[str(hk)] = min(1.0, raw_v)
            adj_out[str(hk)] = min(1.0, adj_v)
            t_out[str(hk)] = t_v

    return {
        "n_hypotheses": len(rw_res.names),
        "n_boot": int(rw_res.n_boot),
        "effective_block_len": float(rw_res.effective_block_len),
        "seed": int(rw_res.seed),
        "ordered_names": list(rw_res.ordered_names),
        "observed_t_stats": t_out,
        "raw_p_values": raw_out,
        "adjusted_p_values": adj_out,
        "min_adjusted_p_value": min(adj_out.values()) if adj_out else 1.0,
        "min_raw_p_value": min(raw_out.values()) if raw_out else 1.0,
        "n_rejected_alpha_005": sum(1 for v in adj_out.values() if v <= 0.05),
        "degenerate_zero_variance_hypotheses": degenerate,
    }


def _summary_distribution(vals: Sequence[float] | np.ndarray) -> dict[str, Any]:
    arr = np.asarray(vals, dtype=np.float64).ravel()
    fin = arr[np.isfinite(arr)]
    if fin.size == 0:
        return {
            "n": 0,
            "mean": math.nan,
            "std": math.nan,
            "min": math.nan,
            "p5": math.nan,
            "median": math.nan,
            "p95": math.nan,
            "max": math.nan,
        }
    q05, q50, q95 = np.quantile(fin, [0.05, 0.50, 0.95])
    return {
        "n": int(fin.size),
        "mean": float(np.mean(fin)),
        "std": float(np.std(fin, ddof=1)) if fin.size >= 2 else 0.0,
        "min": float(np.min(fin)),
        "p5": float(q05),
        "median": float(q50),
        "p95": float(q95),
        "max": float(np.max(fin)),
    }


def _compute_hac_multiplier(
    daily_series: np.ndarray,
    *,
    max_lag: int,
    scale: float = BRIER_TEST_SCALE,
) -> tuple[float, float, float, float]:
    """Return ``(sigma_iid, var_iid, omega_hac, effective_n_multiplier)`` in natural units."""
    arr = np.asarray(daily_series, dtype=np.float64).ravel()
    if arr.size < 2 or not np.all(np.isfinite(arr)):
        return math.nan, math.nan, math.nan, 1.0
    var_iid = float(np.var(arr, ddof=1))
    if not (math.isfinite(var_iid) and var_iid > 0.0):
        return 0.0, 0.0, 0.0, 1.0
    sigma_iid = math.sqrt(var_iid)
    nw = _scaled_newey_west(arr, max_lag=max_lag, scale=scale)
    omega_hac = float(nw["long_run_variance"]) if math.isfinite(float(nw["long_run_variance"])) else var_iid
    mult = max(1.0, omega_hac / var_iid) if (math.isfinite(omega_hac) and omega_hac > 0.0) else 1.0
    return sigma_iid, var_iid, omega_hac, float(mult)


def _build_power_mde_entry(
    *,
    n_obs: int,
    sigma_bss: float,
    mre_bss: float,
    mre_brier: float,
    alpha: float,
    family_size_m: int,
    effective_n_multiplier: float,
    degenerate_zero_sigma_guard: bool = False,
) -> dict[str, Any]:
    """Strictly prospective power & MDE at target power 0.80 and 0.60 (NEVER passes observed_effect)."""
    eff_n_obs = max(2, int(n_obs))
    eff_mult = max(1.0, float(effective_n_multiplier))
    sigma_brier = 0.25 * float(sigma_bss)

    p80_bss = prospective_power_and_mde(
        n_obs=eff_n_obs,
        sigma=float(sigma_bss),
        mre=float(mre_bss),
        alpha=float(alpha),
        target_power=0.80,
        min_power_gate=0.60,
        n_hypotheses=int(family_size_m),
        effective_n_multiplier=eff_mult,
    )
    p60_bss = prospective_power_and_mde(
        n_obs=eff_n_obs,
        sigma=float(sigma_bss),
        mre=float(mre_bss),
        alpha=float(alpha),
        target_power=0.60,
        min_power_gate=0.60,
        n_hypotheses=int(family_size_m),
        effective_n_multiplier=eff_mult,
    )
    p80_brier = prospective_power_and_mde(
        n_obs=eff_n_obs,
        sigma=float(sigma_brier),
        mre=float(mre_brier),
        alpha=float(alpha),
        target_power=0.80,
        min_power_gate=0.60,
        n_hypotheses=int(family_size_m),
        effective_n_multiplier=eff_mult,
    )
    p60_brier = prospective_power_and_mde(
        n_obs=eff_n_obs,
        sigma=float(sigma_brier),
        mre=float(mre_brier),
        alpha=float(alpha),
        target_power=0.60,
        min_power_gate=0.60,
        n_hypotheses=int(family_size_m),
        effective_n_multiplier=eff_mult,
    )

    assert p80_bss.is_prospective_only is True
    assert p60_bss.is_prospective_only is True
    assert abs(p80_bss.power_at_mre - p80_brier.power_at_mre) <= 1e-12

    return {
        "family_size_m": int(family_size_m),
        "n_obs": eff_n_obs,
        "effective_n_multiplier": eff_mult,
        "effective_n": float(p80_bss.effective_n),
        "alpha": float(p80_bss.alpha),
        "alpha_effective": float(p80_bss.alpha_effective),
        "sigma_bss": float(p80_bss.sigma),
        "sigma_brier": float(p80_brier.sigma),
        "mre_bss": float(p80_bss.mre),
        "mre_brier": float(p80_brier.mre),
        "power_at_mre": float(p80_bss.power_at_mre),
        "mde_bss_power_080": float(p80_bss.mde_at_target_power),
        "mde_bss_power_060": float(p60_bss.mde_at_target_power),
        "mde_brier_power_080": float(p80_brier.mde_at_target_power),
        "mde_brier_power_060": float(p60_brier.mde_at_target_power),
        "required_n_at_mre_080": int(p80_bss.required_n_for_target_power),
        "required_n_at_mre_060": int(p60_bss.required_n_for_target_power),
        "underpowered_block": bool(p80_bss.underpowered_block),
        "is_prospective_only": True,
        "degenerate_zero_sigma_guard": bool(degenerate_zero_sigma_guard),
    }


def _assert_recursive_pvalue_floor(
    obj: Any,
    *,
    min_boot_p: float,
    min_shift_p: float,
    path: str = "",
) -> int:
    """Audit every resampling/multiplicity p-value recursively across the JSON tree."""
    count = 0
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            k_str = str(k)
            k_low = k_str.lower()
            child = f"{path}.{k_str}" if path else k_str
            is_shift = "circular_shift" in child.lower()
            floor = min_shift_p if is_shift else min_boot_p

            if k_low in (
                "p_lower",
                "p_consistent",
                "p_upper",
                "p_boot",
                "p_bootstrap",
                "p_value_boot",
                "p_value_circular_shift",
                "p_circular_shift",
                "p_mcs",
                "p_rw",
                "p_rw_64",
                "p_rw_64_raw",
                "p_rw_64_vs_const050",
                "p_romano_wolf",
                "p_romano_wolf_64",
                "p_romano_wolf_64_raw",
                "p_rw_32_estimand",
                "min_adjusted_p_value",
                "min_raw_p_value",
            ):
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    pv = float(v)
                    assert math.isfinite(pv) and floor - 1e-12 <= pv <= 1.0 + 1e-12, (
                        f"Resampling p-value floor breach at {child}: {pv} (floor={floor})"
                    )
                    count += 1
            elif k_low in ("p_value", "p_value_greater") and any(
                tag in path.lower()
                for tag in ("bootstrap", "circular_shift", "spa", "mcs", "romano_wolf")
            ):
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    pv = float(v)
                    assert math.isfinite(pv) and floor - 1e-12 <= pv <= 1.0 + 1e-12, (
                        f"Resampling p-value floor breach at {child}: {pv} (floor={floor})"
                    )
                    count += 1
            elif k_low in (
                "raw_p_values",
                "adjusted_p_values",
                "p_values",
                "p_rw_64_by_baseline",
            ) and isinstance(v, Mapping):
                for sk, sv in v.items():
                    if isinstance(sv, (int, float)) and not isinstance(sv, bool):
                        pv = float(sv)
                        assert math.isfinite(pv) and floor - 1e-12 <= pv <= 1.0 + 1e-12, (
                            f"Resampling p-value floor breach at {child}[{sk}]: {pv} (floor={floor})"
                        )
                        count += 1
            else:
                count += _assert_recursive_pvalue_floor(
                    v, min_boot_p=min_boot_p, min_shift_p=min_shift_p, path=child
                )
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            count += _assert_recursive_pvalue_floor(
                item, min_boot_p=min_boot_p, min_shift_p=min_shift_p, path=f"{path}[{idx}]"
            )
    return count


def _unavailable_cell_dict(
    *,
    estimand: str,
    universe: str,
    horizon_bars: int,
    cost_bps: float,
    embargo_bars: int,
) -> dict[str, Any]:
    return {
        "cell_key": f"{estimand}:{universe}:H{horizon_bars}",
        "estimand": estimand,
        "universe": universe,
        "horizon_bars": int(horizon_bars),
        "status": "DATA_UNAVAILABLE",
        "reason": "DATA_UNAVAILABLE_ON_LOCAL_DISK_ZERO_SYNTHETIC_FABRICATION",
        "implement_authorized": False,
        "round_trip_cost_bps": float(cost_bps),
        "n_symbols": 0,
        "symbols": [],
        "n_folds": 0,
        "embargo_bars": int(embargo_bars),
        "effective_embargo_bars": int(embargo_bars),
        "zero_label_overlap": True,
        "n_oos_observations": 0,
        "n_oos_dates": 0,
    }


# ---------------------------------------------------------------------------
# Synthesis & Markdown Report Rendering
# ---------------------------------------------------------------------------


def _build_exploratory_synthesis(
    *,
    best_cand: str,
    candidate_ranking: Sequence[Mapping[str, Any]],
    eval_cells: Sequence[Mapping[str, Any]],
    joint_64: Mapping[str, Any],
    base_rate_audit: Mapping[str, Any],
    ortho_audit: Mapping[str, Any],
    cal_ablation: Mapping[str, Any],
    abstention_summary: Mapping[str, Any],
    power_diag: Mapping[str, Any],
    alpha: float,
    mre_bss: float,
) -> dict[str, Any]:
    """Synthesize the 5-point scientific diagnosis & honest recommendation strictly from data."""
    n_cells = len(eval_cells)
    n_hyp = int(joint_64["n_hypotheses"])
    best_row = next(r for r in candidate_ranking if r["model_id"] == best_cand)

    # 1. Base-rate centering vs DR-3 v1 bull bias
    br_ov = base_rate_audit["overall_summary"]
    q1 = (
        f"En las {n_cells} celdas evaluadas, la tasa base OOS de los estimandos market-neutral queda "
        f"centrada cerca de 0.50: `EXCESS_SIMPLE` media = {_fmt(br_ov['excess_simple_mean_oos_base_rate'], '.4f')} "
        f"(rango [{_fmt(br_ov['excess_simple_min_oos_base_rate'], '.4f')}, {_fmt(br_ov['excess_simple_max_oos_base_rate'], '.4f')}], "
        f"Uncertainty media = {_fmt(br_ov['excess_simple_mean_uncertainty'], '.5f')}), "
        f"`BETA_HEDGED` media = {_fmt(br_ov['beta_hedged_mean_oos_base_rate'], '.4f')} "
        f"(rango [{_fmt(br_ov['beta_hedged_min_oos_base_rate'], '.4f')}, {_fmt(br_ov['beta_hedged_max_oos_base_rate'], '.4f')}], "
        f"Uncertainty media = {_fmt(br_ov['beta_hedged_mean_uncertainty'], '.5f')}). "
        f"Contraste con DR-3 v1 (retornos direccionales crudos): el sesgo alcista alcanzaba "
        f"0.5477–0.5983 en `US_FULL` (drift neto +17.5 a +141.1 bps) y 0.5194–0.5470 en `ADR_DUAL` "
        f"(drift neto +15.3 a +149.4 bps). Desviación media `|base_rate - 0.50|` reducida de "
        f"{_fmt(br_ov['v1_mean_abs_dev_from_050'], '.4f')} (v1) a {_fmt(br_ov['v2_mean_abs_dev_from_050'], '.4f')} (v2)."
    )

    # 2. Train-only orthogonalization & effective rank gain
    oa_ov = ortho_audit["overall_summary"]
    q2 = (
        f"La ortogonalización secuencial Gram-Schmidt por bloques ajustada estrictamente en `train` "
        f"(cero fuga desde `cal`/`test`) eleva el rango efectivo de participación de Pearson `N_eff` "
        f"desde {_fmt(oa_ov['mean_pearson_neff_before'], '.3f')} a {_fmt(oa_ov['mean_pearson_neff_after'], '.3f')} "
        f"(ganancia media = {_fmt(oa_ov['mean_pearson_neff_gain'], '+.3f')}, positiva en "
        f"{oa_ov['cells_with_positive_pearson_gain']}/{n_cells} celdas; Spearman media "
        f"{_fmt(oa_ov['mean_spearman_neff_before'], '.3f')} -> {_fmt(oa_ov['mean_spearman_neff_after'], '.3f')}), "
        f"con correlación máxima absoluta inter-bloque en `train` = {_fmt(oa_ov['max_cross_block_abs_corr_train'], '.2e')} "
        f"(vs DR-3 v1: `US_FULL` `N_eff = 2.055`, max `|ρ| = 0.831`; `ADR_DUAL` `N_eff = 1.922`, max `|ρ| = 0.924`)."
    )

    # 3. Calibration ablation & Murphy decomposition (Reliability vs Resolution)
    raw_row = cal_ablation["by_model"]["v2a_ortho_raw"]
    platt_row = cal_ablation["by_model"]["v2b_ortho_platt"]
    iso_row = cal_ablation["by_model"]["v2c_ortho_isotonic_pava"]
    temp_row = cal_ablation["by_model"]["v2d_ortho_temp_shrink"]
    q3 = (
        f"La calibración causal en `cal` corrige la descalibración severa de DR-3 v1 "
        f"(v1 `Reliability` = 0.0259–0.0313, `Brier` = 0.2671–0.2776, `BSS` = -0.110 a -0.068). "
        f"En DR-3 v2 (descomposición de Murphy exacta con residual `<= 1e-12`; tabla 2dp / 3dp): "
        f"`v2a_ortho_raw` Brier = {_fmt(raw_row['mean_brier'], '.5f')} (BSS = {_fmt(raw_row['mean_bss_vs_const050'], '+.5f')}, "
        f"Rel_2dp = {_fmt(raw_row['mean_reliability_2dp'], '.5f')}, Res_2dp = {_fmt(raw_row['mean_resolution_2dp'], '.5f')}); "
        f"`v2b_ortho_platt` Brier = {_fmt(platt_row['mean_brier'], '.5f')} (BSS = {_fmt(platt_row['mean_bss_vs_const050'], '+.5f')}, "
        f"Rel_2dp = {_fmt(platt_row['mean_reliability_2dp'], '.5f')}, Res_2dp = {_fmt(platt_row['mean_resolution_2dp'], '.5f')}); "
        f"`v2c_ortho_isotonic_pava` Brier = {_fmt(iso_row['mean_brier'], '.5f')} (BSS = {_fmt(iso_row['mean_bss_vs_const050'], '+.5f')}, "
        f"Rel_2dp = {_fmt(iso_row['mean_reliability_2dp'], '.5f')}, Res_2dp = {_fmt(iso_row['mean_resolution_2dp'], '.5f')}); "
        f"`v2d_ortho_temp_shrink` Brier = {_fmt(temp_row['mean_brier'], '.5f')} (BSS = {_fmt(temp_row['mean_bss_vs_const050'], '+.5f')}, "
        f"Rel_2dp = {_fmt(temp_row['mean_reliability_2dp'], '.5f')}, Res_2dp = {_fmt(temp_row['mean_resolution_2dp'], '.5f')}, "
        f"mediana `T` = {_fmt(cal_ablation['fitted_parameters']['temp_shrink_T']['median'], '.2f')}). "
        f"Celdas con `Resolution_2dp > Reliability_2dp` en el mejor candidato (`{best_cand}`): "
        f"{cal_ablation['by_model'][best_cand]['cells_res_gt_rel_2dp']}/{n_cells}."
    )

    # 4. 64-hypothesis multiplicity survival & selective abstention net bps
    rw_c05 = joint_64["romano_wolf_64_brier_by_reference"].get("CONST_050", {})
    rw_cbr = joint_64["romano_wolf_64_brier_by_reference"].get("CAUSAL_BASE_RATE", {})
    rw_rs1 = joint_64["romano_wolf_64_brier_by_reference"].get("SIMPLE_RS_SPY_1F", {})
    spa_c05 = joint_64["spa_64_brier_by_reference"].get("CONST_050", {})
    spa_cbr = joint_64["spa_64_brier_by_reference"].get("CAUSAL_BASE_RATE", {})
    spa_rs1 = joint_64["spa_64_brier_by_reference"].get("SIMPLE_RS_SPY_1F", {})

    n_rej_c05 = int(rw_c05.get("n_rejected_alpha_005", 0))
    n_rej_cbr = int(rw_cbr.get("n_rejected_alpha_005", 0))
    n_rej_rs1 = int(rw_rs1.get("n_rejected_alpha_005", 0))
    p_spa_c05 = float(spa_c05.get("p_consistent", 1.0))
    p_spa_cbr = float(spa_cbr.get("p_consistent", 1.0))
    p_spa_rs1 = float(spa_rs1.get("p_consistent", 1.0))
    min_rw_c05 = float(rw_c05.get("min_adjusted_p_value", 1.0))
    min_rw_cbr = float(rw_cbr.get("min_adjusted_p_value", 1.0))
    min_rw_rs1 = float(rw_rs1.get("min_adjusted_p_value", 1.0))

    max_bss_any = max(
        (
            float(c["model_metrics"][m]["bss_vs_const050"])
            for c in eval_cells
            for m in V2_CANDIDATE_MODEL_IDS
        ),
        default=math.nan,
    )
    cells_ge_mre = sum(
        1
        for c in eval_cells
        for m in V2_CANDIDATE_MODEL_IDS
        if float(c["model_metrics"][m]["bss_vs_const050"]) >= mre_bss
    )
    circ_sig_005 = sum(
        1
        for c in eval_cells
        for m in V2_CANDIDATE_MODEL_IDS
        if float(c["model_metrics"][m]["circular_shift_null"]["p_value"]) <= alpha
    )
    best_tau00 = abstention_summary["by_model_and_tau"][best_cand].get("0.00", {})
    best_tau03 = abstention_summary["by_model_and_tau"][best_cand].get("0.03", {})
    best_tau05 = abstention_summary["by_model_and_tau"][best_cand].get("0.05", {})

    q4 = (
        f"Bajo control estricto simultáneo de las {n_hyp} hipótesis (`T_oos` = {joint_64['n_common_oos_dates']} "
        f"fechas sincronizadas, `horizon_floor = {joint_64['horizon_floor']}`, `B = {joint_64['n_boot']}`): "
        f"vs `CONST_050` (`SPA_c` = {_fmt(p_spa_c05)}, min `p_RW64` = {_fmt(min_rw_c05)}, rechazos = {n_rej_c05}/{n_hyp}); "
        f"vs `CAUSAL_BASE_RATE` (`SPA_c` = {_fmt(p_spa_cbr)}, min `p_RW64` = {_fmt(min_rw_cbr)}, rechazos = {n_rej_cbr}/{n_hyp}); "
        f"vs `SIMPLE_RS_SPY_1F` (`SPA_c` = {_fmt(p_spa_rs1)}, min `p_RW64` = {_fmt(min_rw_rs1)}, rechazos = {n_rej_rs1}/{n_hyp}). "
        f"El mayor `BSS vs CONST_050` entre las {n_hyp} combinaciones es {_fmt(max_bss_any, '+.5f')} "
        f"({cells_ge_mre}/{n_hyp} `>= MRE = {mre_bss}`); circular-shift nominal `p <= {alpha}`: {circ_sig_005}/{n_hyp}. "
        f"El mejor candidato medio (`{best_cand}`, BSS medio = {_fmt(best_row['mean_bss_vs_const050'], '+.5f')}, "
        f"MCS 95% en {best_row['cells_in_mcs_95']}/{n_cells} celdas) reporta utilidad neta media de portafolio "
        f"tras costos (`-10` US / `-20` ADR bps): "
        f"`τ=0.00` = {_fmt(best_tau00.get('mean_portfolio_net_bps'), '+.2f')} bps (cov {_fmt_pct(best_tau00.get('mean_coverage'))}), "
        f"`τ=0.03` = {_fmt(best_tau03.get('mean_portfolio_net_bps'), '+.2f')} bps (cov {_fmt_pct(best_tau03.get('mean_coverage'))}), "
        f"`τ=0.05` = {_fmt(best_tau05.get('mean_portfolio_net_bps'), '+.2f')} bps (cov {_fmt_pct(best_tau05.get('mean_coverage'))})."
    )

    # 5. Prospective Power/MDE & Honest Scientific Recommendation
    fv = power_diag["confirmatory_feasibility_verdict"]
    best_mean_bss_c05 = float(best_row["mean_bss_vs_const050"])
    best_mean_bss_rs1 = float(best_row["mean_bss_vs_simple_rs_1f"])
    any_rw_survives_all = (n_rej_c05 > 0) and (n_rej_cbr > 0) and (n_rej_rs1 > 0)
    any_spa_survives_all = (p_spa_c05 <= alpha) and (p_spa_cbr <= alpha) and (p_spa_rs1 <= alpha)
    best_net_bps_pos = any(
        (
            best_tau.get("mean_portfolio_net_bps") is not None
            and math.isfinite(float(best_tau["mean_portfolio_net_bps"]))
            and float(best_tau["mean_portfolio_net_bps"]) > 0.0
            and float(best_tau.get("mean_coverage", 0.0)) >= 0.05
        )
        for best_tau in (best_tau00, best_tau03, best_tau05)
    )

    if any_rw_survives_all and any_spa_survives_all and cells_ge_mre > 0 and best_net_bps_pos:
        if float(fv["max_wf_m1_power_at_mre_ex_ante"]) >= 0.60:
            rec_code = "JUSTIFIES_SCOPED_PREREGISTERED_V2_CONFIRMATORY"
            rec_summary = (
                f"Existe señal exploratoria market-neutral que sobrevive RW-64 y SPA-64 frente a los "
                f"tres benchmarks con BSS >= MRE ({mre_bss}) y retorno neto positivo tras fricciones. "
                f"Se justifica congelar un único candidato (`{best_cand}`) en un manifiesto confirmatorio "
                f"acotado (`M <= 2`), manteniendo el holdout sellado intacto hasta su aprobación."
            )
        else:
            rec_code = "EXPLORATORY_SIGNAL_BUT_UNDERPOWERED_DEFER_HOLDOUT"
            rec_summary = (
                f"Hay evidencia exploratoria que sobrevive multiplicidad, pero la potencia prospectiva "
                f"ex-ante en `MRE = {mre_bss}` es insuficiente (`< 0.60`). NO consumir el holdout sellado "
                f"(`T = 126`) sin ampliar muestra o acotar severamente la familia confirmatoria."
            )
    elif (n_rej_c05 > 0 or p_spa_c05 <= alpha) and cells_ge_mre > 0:
        rec_code = "KEEP_IN_EXPLORATORY_DO_NOT_PROMOTE_TO_CONFIRMATORY"
        rec_summary = (
            f"Se observa mejora parcial sobre `CONST_050` (SPA_c = {_fmt(p_spa_c05)}, RW-64 rechazos = "
            f"{n_rej_c05}/{n_hyp}), pero NO domina simultáneamente a los benchmarks parsimoniosos "
            f"`CAUSAL_BASE_RATE` (SPA_c = {_fmt(p_spa_cbr)}) y `SIMPLE_RS_SPY_1F` (SPA_c = {_fmt(p_spa_rs1)}) "
            f"ni supera costos de transacción de forma consistente. Mantener el holdout sellado 100% intacto."
        )
    elif best_mean_bss_c05 > 0.0 and max_bss_any > 0.0 and (p_spa_c05 < 0.20 or best_mean_bss_rs1 > 0.0):
        rec_code = "ARCHIVE_OR_HOLD_AS_NO_EDGE_DO_NOT_RUN_CONFIRMATORY"
        rec_summary = (
            f"NO abrir corrida confirmatoria ni consumir el holdout sellado (`2026-05-28 .. 2026-11-24`). "
            f"Aunque DR-3 v2 corrige completamente el sesgo alcista v1 (tasa base ~0.50), la colinealidad "
            f"(`N_eff` sube de ~{_fmt(oa_ov['mean_pearson_neff_before'], '.2f')} a ~{_fmt(oa_ov['mean_pearson_neff_after'], '.2f')}) "
            f"y la descalibración v1 (Brier ~0.27 -> ~0.25), la señal predictiva OHLCV market-neutral remanente "
            f"es económicamente marginal (`BSS` medio de `{best_cand}` = {_fmt(best_mean_bss_c05, '+.5f')}, "
            f"máx entre {n_hyp} hipótesis = {_fmt(max_bss_any, '+.5f')} vs `MRE = {mre_bss}`), NO sobrevive "
            f"multiplicidad (`SPA_c` vs `CONST_050` = {_fmt(p_spa_c05)}, min `p_RW64` = {_fmt(min_rw_c05)}, "
            f"`{n_rej_c05}/{n_hyp}` rechazos), y queda por debajo de los costos de ida y vuelta. "
            f"Recomendación honesta: archivar DR-3 como predictor direccional OHLCV-only (no promover a confirmatorio)."
        )
    else:
        rec_code = "ARCHIVE_DR3_DIRECTIONAL_NO_OHLCV_MARKET_NEUTRAL_EDGE"
        rec_summary = (
            f"ARCHIVAR DR-3 como motor predictivo direccional basado exclusivamente en barras diarias OHLCV. "
            f"NO ejecutar corrida confirmatoria ni consumir el holdout sellado (`2026-05-28 .. 2026-11-24`). "
            f"Tras eliminar el sesgo alcista v1 (estimandos centrados en ~0.50), ortogonalizar estrictamente "
            f"en `train` y calibrar en `cal`, ninguna de las {n_hyp} hipótesis supera a `CONST_050` ni a "
            f"los benchmarks parsimoniosos bajo control FWER/SPA (`SPA_c` vs `CONST_050` = {_fmt(p_spa_c05)}, "
            f"vs `CAUSAL_BASE_RATE` = {_fmt(p_spa_cbr)}, vs `SIMPLE_RS_SPY_1F` = {_fmt(p_spa_rs1)}; "
            f"rechazos RW-64 = {n_rej_c05}/{n_hyp}, {n_rej_cbr}/{n_hyp}, {n_rej_rs1}/{n_hyp}; "
            f"máx `BSS` = {_fmt(max_bss_any, '+.5f')} vs `MRE = {mre_bss}`), y la calibración óptima "
            f"(`{best_cand}`) colapsa hacia `p ≈ 0.50` para evitar perder Brier frente al ruido. "
            f"Retomar DR-3 únicamente si se incorporan fuentes de información genuinamente nuevas y PIT "
            f"(p. ej. flujo/posicionamiento de opciones, fundamentales/earnings o microestructura intradiaria)."
        )

    q5 = f"{fv['rationale']} Recomendación final: `{rec_code}` — {rec_summary}"

    return {
        "best_exploratory_candidate": best_cand,
        "selection_warning": "IN_TRAIN_VAL_EXPLORATORY_SELECTION_NOT_CONFIRMATORY",
        "implement_authorized": False,
        "used_sealed_holdout": False,
        "is_holdout_consumed": False,
        "recommendation_code": rec_code,
        "recommendation_summary": rec_summary,
        "justifies_preregistered_confirmatory": rec_code
        == "JUSTIFIES_SCOPED_PREREGISTERED_V2_CONFIRMATORY",
        "five_point_diagnosis": [
            {
                "index": 1,
                "title": "Centrado de tasa base market-neutral (EXCESS_SIMPLE & BETA_HEDGED vs sesgo alcista v1)",
                "finding": q1,
            },
            {
                "index": 2,
                "title": "Ortogonalización causal en train y ganancia de rango efectivo (N_eff)",
                "finding": q2,
            },
            {
                "index": 3,
                "title": "Ablación de calibración en cal y descomposición exacta de Murphy (Reliability vs Resolution)",
                "finding": q3,
            },
            {
                "index": 4,
                "title": f"Control de multiplicidad ({n_hyp} hipótesis RW/SPA, MCS 95%, circular-shift) y abstención neta",
                "finding": q4,
            },
            {
                "index": 5,
                "title": "Potencia prospectiva / MDE (M ∈ {1, 2, 4, 8}, T_oos vs T=126) y recomendación honesta",
                "finding": q5,
            },
        ],
    }


def _render_markdown_report(report: Mapping[str, Any]) -> str:
    """Render deterministic comprehensive Markdown report with zero absolute local paths."""
    hb = report["holdout_barrier_audit"]
    ds = report["dataset_audit"]
    trunc = report["causal_truncation_audit"]
    cells = report["cells"]
    eval_cells = [c for c in cells if c["status"] == "EVALUATED"]
    unavail_cells = [c for c in cells if c["status"] == "DATA_UNAVAILABLE"]
    joint = report["joint_multiplicity_64"]
    br_audit = report["base_rate_centering_audit"]
    ortho = report["orthogonalization_audit"]
    cal = report["calibration_ablation"]
    abst = report["selective_abstention_summary"]
    power = report["power_mde_feasibility"]
    synth = report["exploratory_synthesis"]
    best_cand = synth["best_exploratory_candidate"]
    n_hyp = int(joint["n_hypotheses"])

    lines: list[str] = [
        "# Informe Exploratorio F3-8 — DR-3 v2 Market-Neutral & Ortogonalización Causal",
        "",
        "> **AVISO DE GOBERNANZA NIVEL 3 (`EXPLORATORY`):** Este estudio es estrictamente exploratorio "
        "sobre `train_val` (`2021-01-15 .. 2026-05-27`). `implement_authorized = False`, "
        "`executionAuthorized = False`, `used_sealed_holdout = False`, `is_holdout_consumed = False`. "
        "Cero barras del holdout sellado (`2026-05-28 .. 2026-11-24`) fueron leídas o consumidas.",
        "",
        "## 1. Identidad del Experimento y Sellos Criptográficos",
        "",
        f"- **Experiment ID:** `{report['experiment_id']}` (`version = {report['version']}`)",
        f"- **Owner Engine:** `{report['owner_engine']}`",
        f"- **Phase:** `{report['phase']}` (`implement_authorized = {report['implement_authorized']}`, `used_sealed_holdout = {report['used_sealed_holdout']}`, `is_holdout_consumed = {report['is_holdout_consumed']}`)",
        f"- **Governance Decision Gate (`propose_reproducible_decision`):** `{report['governance_decision']['decision']}` (`decision_sha256 = {report['governance_decision']['decision_sha256']}`)",
        f"- **Trial ID (ExperimentRegistry):** `{report['trial_id']}`",
        f"- **Manifest SHA-256 (20-field DR-7):** `{report['manifest_sha256']}`",
        f"- **Envelope SHA-256:** `{report['envelope_sha256']}`",
        f"- **Data Snapshot SHA-256:** `{ds['data_snapshot_sha256']}`",
        f"- **Code Git Commit SHA:** `{report['code_git_commit_sha']}`",
        f"- **Report SHA-256 (`allow_nan=False`, `sort_keys=True`):** `{report['report_sha256']}`",
        f"- **Parámetros globales:** `alpha = {report['nominal_alpha']}`, `target_power = {report['target_power']}`, `MRE_BSS = {report['minimum_relevant_effect']}` (`MRE_Brier = {report['minimum_relevant_effect_brier']}`), `n_boot = {report['resampling_config']['n_boot']}`, `n_shifts = {report['resampling_config']['n_shifts']}`, `seed = {report['resampling_config']['random_seed']}`",
        f"- **Mejor candidato exploratorio (*in-train_val*, no confirmatorio):** `{best_cand}`",
        f"- **Recomendación honesta:** **`{synth['recommendation_code']}`**",
        "",
        "## 2. Auditoría PIT, Barrera de Holdout Sellado, DAG y Truncamiento Causal Conjunto",
        "",
        f"- **Modo de selección de universo:** `{ds['selection_mode']}` | **Símbolos totales cargados:** `{ds['symbols_loaded']}` (`delisted_count = {ds['delisted_count']}`)",
        f"- **Particiones v2:** `US_FULL_EX_SPY` = `{ds['v2_counts_by_universe'].get('US_FULL_EX_SPY', 0)}` activos (`SPY` excluido estrictamente: `{ds['spy_excluded_from_targets']}`), `ADR_DUAL` = `{ds['v2_counts_by_universe'].get('ADR_DUAL', 0)}` ADRs, `BYMA_LITE` = **`DATA_UNAVAILABLE`** (`0` archivos locales, cero fabricación sintética).",
        f"- **Benchmark causal `SPY`:** `{ds['spy_bars_loaded']}` sesiones (`{ds['spy_date_min']} .. {ds['spy_date_max']}`).",
        f"- **Invariantes PIT & DAG Kahn:** `pit_valid = {report['pit_valid']}`, `dag_valid = {report['dag_valid']}` (`{report['dag_audit']['node_count']}` nodos, `{report['dag_audit']['error_count']}` errores).",
        f"- **Barrera de Holdout Sellado (`{hb['sealed_holdout_window'][0]} .. {hb['sealed_holdout_window'][1]}`):**",
        f"  - `ohlcv_holdout_bars_loaded = {hb['ohlcv_holdout_bars_loaded']}` (excluidas en disco: `{hb['ohlcv_holdout_rows_excluded_on_disk']}`)",
        f"  - `spy_holdout_bars_loaded = {hb['spy_holdout_bars_loaded']}` (`max_spy_trade_date = {hb['max_spy_trade_date']}`)",
        f"  - `splits_holdout_events_loaded = {hb['splits_holdout_events_loaded']}` (excluidos en disco: `{hb['splits_holdout_events_excluded_on_disk']}`)",
        f"  - `orats_iv30_rows_loaded = {hb['orats_iv30_rows_loaded']}` (`orats_iv30_holdout_rows_loaded = {hb['orats_iv30_holdout_rows_loaded']}`, 100% IV-free)",
        f"  - `max_ohlcv_trade_date = {hb['max_ohlcv_trade_date']}` (`max_date_strictly_before_holdout = {hb['max_date_strictly_before_holdout']}`)",
        f"- **Truncamiento Causal Conjunto Símbolo + `SPY` (`bars[t+1..]` perturbados simultáneamente):**",
        f"  - `all_passed = {trunc['all_passed']}`, `tol = {trunc['tol']}`, `max_abs_diff = {trunc['max_abs_diff']}`",
        f"  - Símbolos auditados (`{trunc['n_symbols_checked']}`): `{', '.join(trunc['symbols_checked'])}`",
        f"  - Deslistados auditados (`{len(trunc['delisted_symbols_checked'])}`): `{', '.join(trunc['delisted_symbols_checked']) if trunc['delisted_symbols_checked'] else 'ninguno'}`",
        "",
        "## 3. Auditoría de Centrado de Tasa Base (`~0.50` vs Sesgo Alcista DR-3 v1)",
        "",
        "| Estimando | Universo | H | `N_obs` OOS | Empates Excl. | Base Rate `train` | Base Rate `cal` | Base Rate `test` (OOS) | `|p̄ - 0.50|` v2 | Uncertainty v2 | Base Rate v1 (Raw) | `|p̄ - 0.50|` v1 |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]

    for row in br_audit["by_cell"]:
        lines.append(
            f"| `{row['estimand']}` | `{row['universe']}` | {row['horizon_bars']} "
            f"| {row['n_oos_observations']} | {row['exact_ties_excluded']} "
            f"| {_fmt(row['mean_train_base_rate'], '.4f')} | {_fmt(row['mean_cal_base_rate'], '.4f')} "
            f"| {_fmt(row['oos_base_rate'], '.4f')} | {_fmt(row['abs_dev_from_050_v2'], '.4f')} "
            f"| {_fmt(row['oos_uncertainty'], '.5f')} | {_fmt(row['v1_reference_base_rate'], '.4f')} "
            f"| {_fmt(row['v1_reference_abs_dev_from_050'], '.4f')} |"
        )

    lines.extend(
        [
            "",
            "## 4. Ortogonalización Causal en `train` y Ganancia de Rango Efectivo (`N_eff`)",
            "",
            "| Universo | Estimando | H | Folds | `N_eff` Pearson (Antes) | `N_eff` Pearson (Después) | Δ `N_eff` Pearson | `N_eff` Spearman (Antes) | `N_eff` Spearman (Después) | Max `|ρ|` Inter-Bloque (`train`) | `N_eff` v1 Ref |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for row in ortho["by_cell"]:
        lines.append(
            f"| `{row['universe']}` | `{row['estimand']}` | {row['horizon_bars']} | {row['n_folds']} "
            f"| {_fmt(row['mean_pearson_neff_before'], '.3f')} | {_fmt(row['mean_pearson_neff_after'], '.3f')} "
            f"| {_fmt(row['mean_pearson_neff_gain'], '+.3f')} "
            f"| {_fmt(row['mean_spearman_neff_before'], '.3f')} | {_fmt(row['mean_spearman_neff_after'], '.3f')} "
            f"| {_fmt(row['max_cross_block_abs_corr_train'], '.2e')} "
            f"| {_fmt(row['v1_reference_neff'], '.3f')} |"
        )

    lines.extend(
        [
            "",
            "## 5. Resultados por Celda (16 Evaluadas + `BYMA_LITE` `DATA_UNAVAILABLE`)",
            "",
            "### 5.1 Resumen Comparativo de las 16 Celdas Evaluadas (Mejor Candidato vs 3 Baselines y MCS 95%)",
            "",
            "| Celda | Folds | Embargo | `T_oos` | `N_obs` | Brier `CBR` | Brier `RS1F` | Mejor Cand. | Brier Cand. | `BSS` vs `0.50` | `BSS` vs `CBR` | `BSS` vs `RS1F` | ΔLogLoss vs `0.50` | NW `t` (vs `0.50`) | `p_boot` | `p_shift` | `p_RW64` | MCS 95% (7 modelos) |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        ]
    )

    for c in eval_cells:
        mm = c["model_metrics"]
        bc = c["best_candidate_in_cell"]
        bm = mm[bc]
        pw0 = c["pairwise_vs_baselines"][bc]["CONST_050"]
        mcs_inc = ", ".join(c["mcs_95_brier"]["included_names"])
        lines.append(
            f"| `{c['cell_key']}` | {c['n_folds']} | {c['embargo_bars']} | {c['n_oos_dates']} "
            f"| {c['n_oos_observations']} | {_fmt(mm['CAUSAL_BASE_RATE']['brier_score'], '.5f')} "
            f"| {_fmt(mm['SIMPLE_RS_SPY_1F']['brier_score'], '.5f')} | `{bc}` "
            f"| {_fmt(bm['brier_score'], '.5f')} | {_fmt(bm['bss_vs_const050'], '+.5f')} "
            f"| {_fmt(bm['bss_vs_causal_base_rate'], '+.5f')} | {_fmt(bm['bss_vs_simple_rs_1f'], '+.5f')} "
            f"| {_fmt(bm['log_loss_improvement_vs_const050'], '+.5f')} "
            f"| {_fmt(pw0['newey_west_brier']['t_stat'], '.2f')} "
            f"| {_fmt(pw0['stationary_bootstrap']['p_value_greater'], '.4f')} "
            f"| {_fmt(bm['circular_shift_null']['p_value'], '.4f')} "
            f"| {_fmt(pw0['p_rw_64'], '.4f')} | `{mcs_inc}` |"
        )

    if unavail_cells:
        lines.append(
            f"| `*:BYMA_LITE:H*` ({len(unavail_cells)} celdas) | 0 | 15 | 0 | 0 | — | — | `DATA_UNAVAILABLE` | — | — | — | — | — | — | — | — | — | `DATA_UNAVAILABLE` |"
        )

    lines.extend(
        [
            "",
            "### 5.2 Matriz Completa de las 64 Hipótesis (`(estimando, universo, H, candidato)`)",
            "",
            "| Celda | Candidato | Brier | `BSS` vs `0.50` | `BSS` vs `CBR` | `BSS` vs `RS1F` | LogLoss | Unc | Rel (2dp) | Res (2dp) | Resid. Murphy | `p_shift` | `p_RW64` (`0.50`) | `p_RW64` (`CBR`) | `p_RW64` (`RS1F`) | MCS `p` |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for c in eval_cells:
        mcs_p = c["mcs_95_brier"]["p_values"]
        for cand_id in report["models"]["candidates"]:
            cm = c["model_metrics"][cand_id]
            md = cm["murphy_decomposition"]
            pw = c["pairwise_vs_baselines"][cand_id]
            lines.append(
                f"| `{c['cell_key']}` | `{cand_id}` | {_fmt(cm['brier_score'], '.5f')} "
                f"| {_fmt(cm['bss_vs_const050'], '+.5f')} | {_fmt(cm['bss_vs_causal_base_rate'], '+.5f')} "
                f"| {_fmt(cm['bss_vs_simple_rs_1f'], '+.5f')} | {_fmt(cm['log_loss'], '.5f')} "
                f"| {_fmt(md['uncertainty'], '.5f')} | {_fmt(md['reliability'], '.5f')} "
                f"| {_fmt(md['resolution'], '.5f')} | {_fmt(md['identity_residual'], '.1e')} "
                f"| {_fmt(cm['circular_shift_null']['p_value'], '.4f')} "
                f"| {_fmt(pw['CONST_050']['p_rw_64'], '.4f')} "
                f"| {_fmt(pw['CAUSAL_BASE_RATE']['p_rw_64'], '.4f')} "
                f"| {_fmt(pw['SIMPLE_RS_SPY_1F']['p_rw_64'], '.4f')} "
                f"| {_fmt(mcs_p.get(cand_id), '.4f')} |"
            )

    lines.extend(
        [
            "",
            "## 6. Ablación de Calibración (`Raw` vs `Platt` vs `Isotonic PAVA` vs `TempShrink`)",
            "",
            "> Nota sobre descomposición de Murphy: `murphy_unrounded` agrupa por probabilidad float64 exacta "
            "(residual `<= 1e-12`, pero en modelos logit continuos casi cada observación es un grupo singleton). "
            "Se reportan además `round_decimals=2` (bins de 0.01, paridad con DR-3 v1) y `round_decimals=3` "
            "(bins de 0.001, mayor resolución alrededor de `0.50`), todos con identidad exacta `|Brier - (Unc + Rel - Res)| <= 1e-12`.",
            "",
            "| Modelo | Brier Medio | `BSS` Medio (`0.50`) | `BSS` Medio (`CBR`) | `BSS` Medio (`RS1F`) | LogLoss Medio | Rel (2dp) | Res (2dp) | Rel (3dp) | Res (3dp) | Max Resid. Murphy | Media `|p - 0.50|` | Celdas `Res>Rel` (2dp) | Celdas en MCS 95% |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for m_id in report["models"]["all_evaluated"]:
        row = cal["by_model"][m_id]
        lines.append(
            f"| `{m_id}` | {_fmt(row['mean_brier'], '.5f')} | {_fmt(row['mean_bss_vs_const050'], '+.5f')} "
            f"| {_fmt(row['mean_bss_vs_causal_base_rate'], '+.5f')} | {_fmt(row['mean_bss_vs_simple_rs_1f'], '+.5f')} "
            f"| {_fmt(row['mean_log_loss'], '.5f')} | {_fmt(row['mean_reliability_2dp'], '.5f')} "
            f"| {_fmt(row['mean_resolution_2dp'], '.5f')} | {_fmt(row['mean_reliability_3dp'], '.5f')} "
            f"| {_fmt(row['mean_resolution_3dp'], '.5f')} | {_fmt(row['max_identity_residual'], '.1e')} "
            f"| {_fmt(row['mean_abs_dev_from_050'], '.4f')} | {row['cells_res_gt_rel_2dp']}/{row['n_cells']} "
            f"| {row['cells_in_mcs_95']}/{row['n_cells']} |"
        )

    lines.extend(
        [
            "",
            "### 6.1 Deltas Pareados de Calibración (positivo = `to_model` mejora Brier sobre `from_model`)",
            "",
            "| Ablación | Desde | Hacia | ΔBrier Medio | Δ`BSS` Medio (`0.50`) | ΔRel (2dp) | ΔRes (2dp) | Celdas Mejoradas |",
            "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for pair in cal["pairwise_ablations"]:
        lines.append(
            f"| `{pair['ablation_id']}` | `{pair['from_model']}` | `{pair['to_model']}` "
            f"| {_fmt(pair['mean_brier_gain'], '+.6f')} | {_fmt(pair['mean_bss_gain'], '+.5f')} "
            f"| {_fmt(pair['mean_reliability_reduction_2dp'], '+.5f')} "
            f"| {_fmt(pair['mean_resolution_gain_2dp'], '+.5f')} "
            f"| {pair['n_cells_improved_brier']}/{pair['n_cells']} |"
        )

    fp = cal["fitted_parameters"]
    lines.extend(
        [
            "",
            "### 6.2 Distribución de Parámetros Ajustados en `cal` (Todos los Folds y Celdas)",
            "",
            "| Parámetro | N Folds | Min | p5 | Mediana | Media | p95 | Max |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
            f"| Platt `slope_a` | {fp['platt_slope_a']['n']} | {_fmt(fp['platt_slope_a']['min'], '.3f')} | {_fmt(fp['platt_slope_a']['p5'], '.3f')} | {_fmt(fp['platt_slope_a']['median'], '.3f')} | {_fmt(fp['platt_slope_a']['mean'], '.3f')} | {_fmt(fp['platt_slope_a']['p95'], '.3f')} | {_fmt(fp['platt_slope_a']['max'], '.3f')} |",
            f"| Platt `intercept_b` | {fp['platt_intercept_b']['n']} | {_fmt(fp['platt_intercept_b']['min'], '.3f')} | {_fmt(fp['platt_intercept_b']['p5'], '.3f')} | {_fmt(fp['platt_intercept_b']['median'], '.3f')} | {_fmt(fp['platt_intercept_b']['mean'], '.3f')} | {_fmt(fp['platt_intercept_b']['p95'], '.3f')} | {_fmt(fp['platt_intercept_b']['max'], '.3f')} |",
            f"| Isotonic `n_knots` | {fp['isotonic_n_knots']['n']} | {_fmt(fp['isotonic_n_knots']['min'], '.1f')} | {_fmt(fp['isotonic_n_knots']['p5'], '.1f')} | {_fmt(fp['isotonic_n_knots']['median'], '.1f')} | {_fmt(fp['isotonic_n_knots']['mean'], '.1f')} | {_fmt(fp['isotonic_n_knots']['p95'], '.1f')} | {_fmt(fp['isotonic_n_knots']['max'], '.1f')} |",
            f"| TempShrink `T` (`[1, 100]`) | {fp['temp_shrink_T']['n']} | {_fmt(fp['temp_shrink_T']['min'], '.2f')} | {_fmt(fp['temp_shrink_T']['p5'], '.2f')} | {_fmt(fp['temp_shrink_T']['median'], '.2f')} | {_fmt(fp['temp_shrink_T']['mean'], '.2f')} | {_fmt(fp['temp_shrink_T']['p95'], '.2f')} | {_fmt(fp['temp_shrink_T']['max'], '.2f')} |",
            "",
            "## 7. Abstención Selectiva (`τ ∈ {0.00, 0.03, 0.05}`) y Retornos Exceso Netos",
            "",
            "> Costos round-trip deducidos por trade activo: **`10.0 bps`** en `US_FULL_EX_SPY` y **`20.0 bps`** en `ADR_DUAL`. "
            "`portfolio_net_bps = coverage * conditional_net_bps` (anti-gaming vía `selective_prediction_metrics`).",
            "",
            "### 7.1 Promedio Global por Modelo y Umbral `τ`",
            "",
            "| Modelo | `τ` | Cobertura Media | Trades Activos | `BSS` Selectivo (`0.50`) | AURC Media | E-AURC Media | Bruto Cond. (bps) | Neto Cond. (bps) | Neto Portafolio (bps) | Celdas Neto > 0 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for m_id in report["models"]["candidates"] + ["SIMPLE_RS_SPY_1F", "CAUSAL_BASE_RATE"]:
        if m_id not in abst["by_model_and_tau"]:
            continue
        for tau_k in ("0.00", "0.03", "0.05"):
            row = abst["by_model_and_tau"][m_id].get(tau_k)
            if not row:
                continue
            lines.append(
                f"| `{m_id}` | {tau_k} | {_fmt_pct(row['mean_coverage'])} "
                f"| {_fmt_pct(row['mean_active_trade_rate'])} "
                f"| {_fmt(row['mean_bss_selective_vs_const050'], '+.5f')} "
                f"| {_fmt(row['mean_aurc'], '.5f')} | {_fmt(row['mean_e_aurc'], '.5f')} "
                f"| {_fmt(row['mean_conditional_gross_bps'], '+.2f')} "
                f"| {_fmt(row['mean_conditional_net_bps'], '+.2f')} "
                f"| {_fmt(row['mean_portfolio_net_bps'], '+.2f')} "
                f"| {row['n_cells_positive_portfolio_net_bps']}/{row['n_cells']} |"
            )

    lines.extend(
        [
            "",
            f"### 7.2 Detalle por Universo para el Mejor Candidato (`{best_cand}`) y `v2a_ortho_raw`",
            "",
            "| Modelo | Universo | `τ` | Costo (bps) | Cobertura | `BSS` Selectivo | Bruto Cond. (bps) | Neto Cond. (bps) | Neto Portafolio (bps) |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    shown_models = [best_cand] if best_cand == "v2a_ortho_raw" else [best_cand, "v2a_ortho_raw"]
    for m_id in shown_models:
        for uni in V2_UNIVERSES_EVALUATED:
            ub = abst["by_model_universe_tau"].get(m_id, {}).get(uni, {})
            for tau_k in ("0.00", "0.03", "0.05"):
                row = ub.get(tau_k)
                if not row:
                    continue
                lines.append(
                    f"| `{m_id}` | `{uni}` | {tau_k} | {V2_ROUND_TRIP_COST_BPS[uni]:.1f} "
                    f"| {_fmt_pct(row['mean_coverage'])} "
                    f"| {_fmt(row['mean_bss_selective_vs_const050'], '+.5f')} "
                    f"| {_fmt(row['mean_conditional_gross_bps'], '+.2f')} "
                    f"| {_fmt(row['mean_conditional_net_bps'], '+.2f')} "
                    f"| {_fmt(row['mean_portfolio_net_bps'], '+.2f')} |"
                )

    lines.extend(
        [
            "",
            f"## 8. Control Conjunto de Multiplicidad ({n_hyp} Hipótesis Simultáneas)",
            "",
            f"- **Fechas OOS sincronizadas comunes (`T_oos`):** `{joint['n_common_oos_dates']}` (`{joint.get('common_oos_date_min')} .. {joint.get('common_oos_date_max')}`)",
            f"- **Bootstrap estacionario whole-date:** `n_boot = {joint['n_boot']}`, `horizon_floor = {joint['horizon_floor']}`, `seed = {joint['seed']}`, `brier_test_scale = {joint['brier_test_scale']:.0f}`",
            "",
            "| Benchmark | `M` | `t_SPA` | `SPA_l` | `SPA_c` | `SPA_u` | Mejor Hipótesis (`SPA`) | Min `p_raw` (`RW`) | Min `p_adj` (`RW-64`) | Rechazos `RW-64` (`α=0.05`) |",
            "| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |",
        ]
    )

    for ref_id in report["models"]["baselines"]:
        sp = joint["spa_64_brier_by_reference"].get(ref_id, {})
        rw = joint["romano_wolf_64_brier_by_reference"].get(ref_id, {})
        lines.append(
            f"| `{ref_id}` | {n_hyp} | {_fmt(sp.get('t_stat'), '.3f')} "
            f"| {_fmt(sp.get('p_lower'), '.4f')} | {_fmt(sp.get('p_consistent'), '.4f')} "
            f"| {_fmt(sp.get('p_upper'), '.4f')} | `{sp.get('best_hypothesis_name')}` "
            f"| {_fmt(rw.get('min_raw_p_value'), '.4f')} | {_fmt(rw.get('min_adjusted_p_value'), '.4f')} "
            f"| {rw.get('n_rejected_alpha_005', 0)}/{n_hyp} |"
        )

    lines.extend(
        [
            "",
            "### 8.1 MCS 95% Agrupado por Horizonte (7 Modelos en Pérdida Brier Diaria)",
            "",
            "| Horizonte | Celdas Agrupadas | `T_common` | Modelos Incluidos en MCS 95% | `p_MCS` (`CONST_050`) | `p_MCS` (`RS1F`) | `p_MCS` (`v2b_platt`) | `p_MCS` (`v2d_temp`) |",
            "| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |",
        ]
    )
    for h in report["horizons"]:
        hk = f"H{h}"
        mb = joint["mcs_95_by_horizon_pooled"].get(hk)
        if not mb:
            continue
        pm = mb["p_values"]
        lines.append(
            f"| `{hk}` | {len(mb['cells_included'])} | {mb['n_common_dates']} "
            f"| `{', '.join(mb['included_names'])}` "
            f"| {_fmt(pm.get('CONST_050'), '.4f')} | {_fmt(pm.get('SIMPLE_RS_SPY_1F'), '.4f')} "
            f"| {_fmt(pm.get('v2b_ortho_platt'), '.4f')} | {_fmt(pm.get('v2d_ortho_temp_shrink'), '.4f')} |"
        )

    lines.extend(
        [
            "",
            f"## 9. Diagnóstico Prospectivo de Potencia y MDE (`M ∈ {{1, 2, 4, 8}}`, Candidato `{best_cand}`)",
            "",
            "> **Strictly Prospective Only:** Todos los cálculos llaman a `prospective_power_and_mde(..., observed_effect=None)` "
            f"con `MRE_BSS = {power['mre_bss']}` (`MRE_Brier = {power['mre_brier']}` sobre `0.25`) y factor HAC "
            "`effective_n_multiplier = max(1.0, omega_hac / var_iid)`. "
            "Se muestran tanto la dispersión propia `σ_BSS` del mejor candidato (`v2d`/`v2b`) como la dispersión "
            "ex-ante sin contracción (`train` Fold-1 de `v2a_ortho_raw`), porque un clasificador contraído hacia `p ≈ 0.50` "
            "reduce mecánicamente `σ(1 - 4·Brier_t) = O(|p - 0.50|)` sin poder alcanzar `BSS = 0.005`.",
            "",
            f"- **Veredicto de factibilidad prospectiva:** **`{power['confirmatory_feasibility_verdict']['verdict']}`**",
            f"- {power['confirmatory_feasibility_verdict']['rationale']}",
            "",
            f"### 9.1 Escala Walk-Forward (`T_oos`) y Holdout Sellado (`T = {power['sealed_holdout_sessions']}`) vs `CONST_050` — `σ_BSS` del Mejor Candidato (`{best_cand}`)",
            "",
            "| Celda | `σ_BSS` (`cand`) | `mult_HAC` | `M` | `Power@MRE` (`T_oos`) | `MDE_BSS@0.80` (`T_oos`) | `MDE_BSS@0.60` (`T_oos`) | `MDE_Brier@0.80` (`T_oos`) | `Power@MRE` (`T=126`) | `MDE_BSS@0.80` (`T=126`) | `MDE_BSS@0.60` (`T=126`) | `N_req@0.80` |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for ck in power["by_cell"]:
        rb = power["by_cell"][ck]["by_reference"]["CONST_050"]
        for m_fam in power["family_sizes_evaluated"]:
            wf = rb["walkforward_scale"][f"M{m_fam}"]
            ho = rb["sealed_holdout_scale"][f"M{m_fam}"]
            lines.append(
                f"| `{ck}` | {_fmt(rb['sigma_bss_oos'], '.5f')} | {_fmt(rb['effective_n_multiplier_hac'], '.2f')} "
                f"| {m_fam} | {_fmt(wf['power_at_mre'], '.3f')} | {_fmt(wf['mde_bss_power_080'], '.5f')} "
                f"| {_fmt(wf['mde_bss_power_060'], '.5f')} | {_fmt(wf['mde_brier_power_080'], '.6f')} "
                f"| {_fmt(ho['power_at_mre'], '.3f')} | {_fmt(ho['mde_bss_power_080'], '.5f')} "
                f"| {_fmt(ho['mde_bss_power_060'], '.5f')} | {wf['required_n_at_mre_080']} |"
            )

    lines.extend(
        [
            "",
            "### 9.2 Referencia Ex-Ante Sin Contracción (`σ_BSS` Fold-1 `train` de `v2a_ortho_raw`, Cero Fuga OOS) vs `CONST_050`",
            "",
            "| Celda | `σ_BSS` Fold-1 `train` | `mult_HAC` | `M` | `Power@MRE` (`T_oos`) | `MDE_BSS@0.80` (`T_oos`) | `MDE_BSS@0.60` (`T_oos`) | `Power@MRE` (`T=126`) | `MDE_BSS@0.80` (`T=126`) | `N_req@0.80` |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for ck in power["by_cell"]:
        rb = power["by_cell"][ck]["by_reference"]["CONST_050"]
        for m_fam in (1, 4, 8):
            mk = f"M{m_fam}"
            if mk not in rb["walkforward_scale_ex_ante_train0"]:
                continue
            wf = rb["walkforward_scale_ex_ante_train0"][mk]
            ho = rb["sealed_holdout_scale_ex_ante_train0"][mk]
            lines.append(
                f"| `{ck}` | {_fmt(rb['ex_ante_train0_sigma_bss'], '.5f')} | {_fmt(wf['effective_n_multiplier'], '.2f')} "
                f"| {m_fam} | {_fmt(wf['power_at_mre'], '.3f')} | {_fmt(wf['mde_bss_power_080'], '.5f')} "
                f"| {_fmt(wf['mde_bss_power_060'], '.5f')} | {_fmt(ho['power_at_mre'], '.3f')} "
                f"| {_fmt(ho['mde_bss_power_080'], '.5f')} | {wf['required_n_at_mre_080']} |"
            )

    lines.extend(
        [
            "",
            "## 10. Diagnóstico Científico de 5 Puntos y Recomendación Honesta",
            "",
        ]
    )
    for pt in synth["five_point_diagnosis"]:
        lines.append(f"{pt['index']}. **{pt['title']}:** {pt['finding']}")

    lines.extend(
        [
            "",
            f"### Veredicto Exploratorio Final: `{synth['recommendation_code']}`",
            "",
            f"- {synth['recommendation_summary']}",
            f"- **Justifica corrida confirmatoria DR-3 v2 prerregistrada:** `{synth['justifies_preregistered_confirmatory']}`",
            f"- **Gobernanza Nivel 3 intacta:** `phase = {report['phase']}`, `implement_authorized = {report['implement_authorized']}`, `used_sealed_holdout = {report['used_sealed_holdout']}`, `is_holdout_consumed = {report['is_holdout_consumed']}`.",
            "",
        ]
    )
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Main Exploratory Runner
# ---------------------------------------------------------------------------


def run_v2_exploratory(
    manifest_path: Path | str,
    report_dir: Path | str,
    *,
    data_root: Path | str | None = None,
    registry_path: Path | str = ":memory:",
    symbols_filter: Sequence[str] | None = None,
    verify_snapshot_sha: bool | None = None,
    allow_small_sample_test_splits: bool = False,
    n_boot: int = 2000,
    n_shifts: int = 2000,
) -> dict[str, Any]:
    """Execute the full DR-3 v2 exploratory study and write deterministic JSON + Markdown reports."""
    if n_boot < 1 or n_shifts < 1:
        raise ValueError(f"n_boot ({n_boot}) and n_shifts ({n_shifts}) must be >= 1")

    # 1. Validate immutable manifest (20 DR-7 fields + dual SHA-256), DAG & PIT dataset
    prereg = load_dr3_v2_exploratory_manifest(Path(manifest_path), require_seals=True)
    manifest = prereg.manifest
    if prereg.phase != "EXPLORATORY" or manifest.phase != "EXPLORATORY":
        raise ManifestValidationError(
            f"DR-3 v2 exploratory runner requires phase == 'EXPLORATORY', got {manifest.phase!r}"
        )
    if prereg.owner_engine != "DR-3":
        raise ManifestValidationError(
            f"DR-3 v2 exploratory runner requires owner_engine == 'DR-3', got {prereg.owner_engine!r}"
        )

    dag_res = verify_dr3_v2_feature_dag()
    if not dag_res.valid:
        raise RuntimeError(f"DR-3 v2 feature DAG verification failed: {dag_res.cycle_nodes}")

    ho_start, ho_end = manifest.sealed_holdout
    resolved_root = Path(data_root) if data_root is not None else None
    dataset = load_v2_market_neutral_dataset(
        data_root=resolved_root,
        phase="EXPLORATORY",
        sealed_holdout_start=ho_start,
        sealed_holdout_end=ho_end,
        allow_holdout=False,
        symbols_filter=symbols_filter,
    )

    should_verify_sha = (
        bool(verify_snapshot_sha)
        if verify_snapshot_sha is not None
        else (symbols_filter is None and data_root is None)
    )
    if should_verify_sha and dataset.data_snapshot_sha256 != prereg.data_snapshot_version:
        raise ManifestValidationError(
            "DATA_SNAPSHOT_SHA256_MISMATCH: "
            f"loaded={dataset.data_snapshot_sha256!r} != manifest={prereg.data_snapshot_version!r}"
        )

    if not dataset.pit_valid:
        raise RuntimeError("PIT invariant validation failed on loaded DR-3 v2 dataset")

    ha = dataset.holdout_audit
    assert ha.holdout_authorized is False
    assert ha.ohlcv_holdout_bars_loaded == 0
    assert ha.spy_holdout_bars_loaded == 0
    assert ha.splits_holdout_events_loaded == 0
    assert ha.orats_iv30_rows_loaded == 0
    assert ha.orats_iv30_holdout_rows_loaded == 0
    if ha.max_ohlcv_trade_date is not None:
        assert ha.max_ohlcv_trade_date < ho_start
    if ha.max_spy_trade_date is not None:
        assert ha.max_spy_trade_date < ho_start

    # 2. Joint Symbol + SPY Causal Truncation & Future Perturbation Audit (tol = 0.0)
    trunc_report = run_joint_symbol_spy_truncation_audit(
        dataset,
        n_cuts_per_symbol=4,
        tol=0.0,
    )
    if not trunc_report.all_passed or trunc_report.max_abs_diff != 0.0:
        raise RuntimeError(
            f"Joint symbol+SPY causal truncation audit FAILED: "
            f"all_passed={trunc_report.all_passed}, max_abs_diff={trunc_report.max_abs_diff}"
        )
    if symbols_filter is None:
        checked_set = set(trunc_report.symbols_checked)
        missing_req = set(V2_TRUNCATION_REQUIRED_SYMBOLS) - checked_set
        if len(checked_set) < 10 or missing_req:
            raise RuntimeError(
                f"Full-universe truncation audit requires >= 10 symbols including all required "
                f"tickers; checked={len(checked_set)}, missing={sorted(missing_req)}"
            )

    # Extract frozen hyperparameters from verified manifest
    hp = prereg.hyperparameter_space_spec
    mde_spec = prereg.diagnostic_mde_spec
    seed = int(manifest.random_seed)
    alpha = float(prereg.nominal_alpha)
    target_power = float(prereg.target_power)
    mcs_alpha = float(manifest.decision_thresholds.get("mcs_alpha", alpha))
    mre_bss = float(mde_spec.get("mre_bss", prereg.minimum_relevant_effect))
    mre_brier = float(mde_spec.get("mre_brier_vs_const050", 0.25 * mre_bss))
    family_sizes_m = tuple(int(x) for x in mde_spec.get("family_sizes_M", DEFAULT_POWER_FAMILY_SIZES))
    holdout_sessions_nominal = int(
        mde_spec.get("holdout_sessions_nominal", SEALED_HOLDOUT_SESSIONS_NOMINAL)
    )

    estimands = prereg.estimands
    universes = prereg.universe_partitions
    horizons = prereg.horizons
    max_h = max(horizons)
    candidate_ids = tuple(prereg.candidate_model_ids)
    baseline_ids = tuple(prereg.baseline_model_ids)
    all_model_ids = (*candidate_ids, *baseline_ids)

    beta_window = int(hp.get("beta_window", 60))
    beta_min_obs = int(hp.get("beta_min_obs", 40))
    beta_shrinkage = float(hp.get("beta_shrinkage", 0.70))
    beta_prior = float(hp.get("beta_prior", 1.0))
    beta_clip_raw = hp.get("beta_clip", [0.25, 2.50])
    beta_clip = (float(beta_clip_raw[0]), float(beta_clip_raw[1]))

    axis1_mode = str(hp.get("axis1_standardization_mode", "train_robust_z"))
    std_clip_raw = hp.get("standardization_clip", [-5.0, 5.0])
    std_clip_bound = float(max(abs(float(std_clip_raw[0])), abs(float(std_clip_raw[1]))))
    logit_l2_lambda = float(hp.get("logit_l2_lambda", 1.0))
    platt_l2_lambda = float(hp.get("platt_l2_lambda", 1e-4))
    iso_clip_raw = hp.get("isotonic_clip", [0.01, 0.99])
    iso_clip = (float(iso_clip_raw[0]), float(iso_clip_raw[1]))
    temp_bounds = (float(hp.get("temp_shrink_min", 1.0)), float(hp.get("temp_shrink_max", 100.0)))
    abstention_taus = tuple(float(x) for x in hp.get("abstention_taus", V2_ABSTENTION_TAUS))
    cost_bps_map = {
        str(k): float(v)
        for k, v in dict(hp.get("round_trip_cost_bps", dict(V2_ROUND_TRIP_COST_BPS))).items()
    }
    wf_train = int(hp.get("walkforward_train_sessions", 504))
    wf_cal = int(hp.get("walkforward_cal_sessions", 126))
    wf_test = int(hp.get("walkforward_test_sessions", 126))
    wf_step = int(hp.get("walkforward_step_sessions", 126))
    wf_expanding = bool(hp.get("walkforward_expanding", True))
    embargo_min = int(hp.get("embargo_bars", 15))

    min_boot_p = 1.0 / float(n_boot + 1) - 1e-15
    min_shift_p = 1.0 / float(n_shifts + 1) - 1e-15

    # Precompute causal symbol bundles once across all loaded target symbols
    precomputed = precompute_v2_symbol_bundles(
        dataset,
        horizons=horizons,
        beta_window=beta_window,
        beta_min_obs=beta_min_obs,
        beta_shrinkage=beta_shrinkage,
        beta_prior=beta_prior,
        beta_clip=beta_clip,
    )

    # 3 & 4. Evaluate all (estimand, universe, H) cells
    cell_payloads: list[dict[str, Any]] = []
    cell_results_map: dict[str, V2CellEvaluationResult] = {}
    cell_daily_brier_by_date: dict[str, dict[str, dict[str, float]]] = {}
    eval_cell_keys: list[str] = []
    unavail_cell_keys: list[str] = []

    for estimand in estimands:
        for universe in universes:
            cost_bps = float(cost_bps_map.get(universe, V2_ROUND_TRIP_COST_BPS[universe]))
            for h in horizons:
                ck = f"{estimand}:{universe}:H{h}"
                res = evaluate_v2_cell(
                    dataset,
                    estimand,
                    universe,
                    h,
                    precomputed_bundles=precomputed,
                    axis1_mode=axis1_mode,  # type: ignore[arg-type]
                    standardization_clip=std_clip_bound,
                    logit_l2_lambda=logit_l2_lambda,
                    platt_l2_lambda=platt_l2_lambda,
                    isotonic_clip=iso_clip,
                    temp_shrink_bounds=temp_bounds,
                    abstention_taus=abstention_taus,
                    round_trip_cost_bps=cost_bps,
                    walkforward_train_sessions=wf_train,
                    walkforward_cal_sessions=wf_cal,
                    walkforward_test_sessions=wf_test,
                    walkforward_step_sessions=wf_step,
                    embargo_bars_min=embargo_min,
                    expanding=wf_expanding,
                    allow_small_sample_test_splits=allow_small_sample_test_splits,
                )

                if res.status == "DATA_UNAVAILABLE":
                    unavail_cell_keys.append(ck)
                    cell_payloads.append(
                        _unavailable_cell_dict(
                            estimand=estimand,
                            universe=universe,
                            horizon_bars=h,
                            cost_bps=cost_bps,
                            embargo_bars=max(embargo_min, h),
                        )
                    )
                    continue

                assert res.zero_label_overlap is True, f"Label overlap detected in {ck}"
                assert res.embargo_bars >= h, f"Embargo {res.embargo_bars} < H={h} in {ck}"
                t_oos = res.n_oos_dates
                lag_h = max(h - 1, 1)
                eff_min_shift = (
                    max(1, min(h, t_oos // 2))
                    if (allow_small_sample_test_splits and t_oos < 2 * h)
                    else h
                )

                cell_results_map[ck] = res
                eval_cell_keys.append(ck)

                # Index daily Brier vectors by ISO date for exact whole-date alignment
                cell_daily_brier_by_date[ck] = {
                    m_id: {
                        d_s: float(val)
                        for d_s, val in zip(res.oos_dates, res.daily_brier_by_model[m_id])
                    }
                    for m_id in all_model_ids
                }

                # Shared Politis-Romano whole-date stationary bootstrap indices for this cell
                boot_h = whole_date_stationary_bootstrap(
                    t_oos,
                    n_boot=n_boot,
                    horizon_floor=h,
                    seed=seed,
                )

                # Synchronized circular shift statistic vs CONST_050: 0.25 - (p - y)^2
                stat_fn_025 = make_circular_shift_brier_stat_fn(
                    res.present_mask_2d, baseline_brier=0.25
                )
                stat_fn_by_base: dict[str, Callable[[np.ndarray, np.ndarray], float]] = {
                    "CONST_050": stat_fn_025,
                }
                for base_id in baseline_ids:
                    if base_id != "CONST_050":
                        stat_fn_by_base[base_id] = _make_baseline_circular_shift_stat_fn(
                            res.present_mask_2d,
                            res.probs_2d_by_model[base_id],
                            res.y_true_2d,
                        )

                # Per-model metrics (all 7 models) + exact Murphy assertions + 3dp Murphy
                model_metrics_dict: dict[str, dict[str, Any]] = {}
                for m_id in all_model_ids:
                    ms = res.model_summaries[m_id]
                    assert ms.murphy.identity_residual <= 1e-12, (
                        f"Murphy 2dp identity residual breach in {ck}:{m_id}: {ms.murphy.identity_residual}"
                    )
                    assert ms.murphy_unrounded.identity_residual <= 1e-12, (
                        f"Murphy exact identity residual breach in {ck}:{m_id}: {ms.murphy_unrounded.identity_residual}"
                    )
                    # Direct algebraic cross-check
                    assert abs(
                        ms.murphy.brier_score
                        - (ms.murphy.uncertainty + ms.murphy.reliability - ms.murphy.resolution)
                    ) <= 1e-12
                    assert abs(
                        ms.murphy_unrounded.brier_score
                        - (
                            ms.murphy_unrounded.uncertainty
                            + ms.murphy_unrounded.reliability
                            - ms.murphy_unrounded.resolution
                        )
                    ) <= 1e-12

                    p_vec = res.probs_by_model[m_id]
                    murphy_3dp = murphy_brier_decomposition(res.y_true, p_vec, round_decimals=3)
                    assert murphy_3dp.identity_residual <= 1e-12

                    md_entry = ms.to_strict_json_dict()
                    md_entry["murphy_binned_3dp"] = sanitize_strict_json(
                        {
                            "round_decimals": 3,
                            "brier_score": murphy_3dp.brier_score,
                            "reliability": murphy_3dp.reliability,
                            "resolution": murphy_3dp.resolution,
                            "uncertainty": murphy_3dp.uncertainty,
                            "identity_residual": murphy_3dp.identity_residual,
                            "brier_skill_score_vs_uncertainty": murphy_3dp.brier_skill_score,
                            "n_groups": murphy_3dp.n_groups,
                        }
                    )
                    md_entry["mean_daily_brier"] = float(np.mean(res.daily_brier_by_model[m_id]))
                    md_entry["mean_daily_log_loss"] = float(np.mean(res.daily_log_loss_by_model[m_id]))
                    md_entry["mean_daily_net_bps"] = float(np.mean(res.daily_net_bps_by_model[m_id]))
                    md_entry["prob_distribution"] = sanitize_strict_json(_summary_distribution(p_vec))
                    md_entry["mean_abs_dev_from_050"] = float(np.mean(np.abs(p_vec - 0.50)))
                    model_metrics_dict[m_id] = md_entry

                # Pairwise inference: each candidate (4) vs each baseline (3)
                pairwise_vs_baselines: dict[str, dict[str, Any]] = {}
                for cand_id in candidate_ids:
                    cand_p_2d = res.probs_2d_by_model[cand_id]
                    cand_block: dict[str, Any] = {}
                    d_brier_cand = res.daily_brier_by_model[cand_id]
                    d_ll_cand = res.daily_log_loss_by_model[cand_id]

                    for base_id in baseline_ids:
                        d_brier_gain = res.daily_brier_by_model[base_id] - d_brier_cand
                        d_ll_gain = res.daily_log_loss_by_model[base_id] - d_ll_cand

                        nw_brier = _scaled_newey_west(
                            d_brier_gain, max_lag=lag_h, scale=BRIER_TEST_SCALE
                        )
                        nw_ll = _scaled_newey_west(
                            d_ll_gain, max_lag=lag_h, scale=BRIER_TEST_SCALE
                        )
                        boot_brier = _bootstrap_summary(
                            d_brier_gain,
                            boot_h.indices,
                            effective_block_len=boot_h.effective_block_len,
                        )
                        spa_single = _safe_spa(
                            (d_brier_gain * BRIER_TEST_SCALE)[:, None],
                            n_boot=n_boot,
                            horizon_floor=h,
                            seed=seed,
                            hypothesis_names=(f"{ck}:{cand_id}",),
                        )

                        shift_res = synchronized_circular_shift_null(
                            cand_p_2d,
                            res.y_true_2d,
                            stat_fn_by_base[base_id],
                            n_shifts=n_shifts,
                            min_shift=eff_min_shift,
                            seed=seed,
                            alternative="greater",
                        )
                        assert shift_res.p_value >= min_shift_p, (
                            f"Circular shift p-value below floor in {ck}:{cand_id} vs {base_id}: "
                            f"{shift_res.p_value}"
                        )
                        shift_dict = {
                            "observed_stat": float(shift_res.observed_stat),
                            "null_mean": float(shift_res.null_mean),
                            "null_std": float(shift_res.null_std),
                            "p_value": float(shift_res.p_value),
                            "n_shifts": int(shift_res.n_shifts),
                            "min_shift": int(shift_res.min_shift),
                            "valid_shift_pool_size": int(shift_res.valid_shift_pool_size),
                            "alternative": shift_res.alternative,
                            "seed": int(shift_res.seed),
                        }
                        if base_id == "CONST_050":
                            model_metrics_dict[cand_id]["circular_shift_null"] = shift_dict

                        n_fold_wins = sum(
                            1
                            for fd in res.folds
                            if fd.fold_brier_by_model[cand_id] < fd.fold_brier_by_model[base_id]
                        )
                        fold_win_ratio = (
                            float(n_fold_wins) / float(res.n_folds) if res.n_folds > 0 else math.nan
                        )

                        base_bs_pooled = float(res.model_summaries[base_id].brier_score)
                        cand_bs_pooled = float(res.model_summaries[cand_id].brier_score)
                        bss_rel = (
                            1.0 - cand_bs_pooled / base_bs_pooled
                            if base_bs_pooled > 0.0
                            else math.nan
                        )

                        cand_block[base_id] = {
                            "mean_daily_brier_gain": float(np.mean(d_brier_gain)),
                            "pooled_brier_gain": float(base_bs_pooled - cand_bs_pooled),
                            "pooled_bss_vs_baseline": float(bss_rel),
                            "mean_daily_log_loss_gain": float(np.mean(d_ll_gain)),
                            "pooled_log_loss_gain": float(
                                res.model_summaries[base_id].log_loss
                                - res.model_summaries[cand_id].log_loss
                            ),
                            "fold_win_ratio": fold_win_ratio,
                            "newey_west_brier": nw_brier,
                            "newey_west_log_loss": nw_ll,
                            "stationary_bootstrap": boot_brier,
                            "spa_cell_brier": spa_single,
                            "circular_shift_null": shift_dict,
                        }
                    pairwise_vs_baselines[cand_id] = cand_block

                # Cell-level 4-candidate Hansen SPA vs each baseline
                spa_4cand_by_base: dict[str, Any] = {}
                for base_id in baseline_ids:
                    mat_4 = np.column_stack(
                        [
                            (res.daily_brier_by_model[base_id] - res.daily_brier_by_model[cid])
                            * BRIER_TEST_SCALE
                            for cid in candidate_ids
                        ]
                    )
                    spa_4cand_by_base[base_id] = _safe_spa(
                        mat_4,
                        n_boot=n_boot,
                        horizon_floor=h,
                        seed=seed,
                        hypothesis_names=candidate_ids,
                    )

                # 95% Model Confidence Set over ALL 7 models (daily Brier loss * BRIER_TEST_SCALE)
                mcs_mat = np.column_stack(
                    [res.daily_brier_by_model[m_id] * BRIER_TEST_SCALE for m_id in all_model_ids]
                )
                mcs_res: ModelConfidenceSetResult = model_confidence_set(
                    mcs_mat,
                    alpha=mcs_alpha,
                    n_boot=n_boot,
                    horizon_floor=h,
                    seed=seed,
                    model_names=all_model_ids,
                )
                assert len(mcs_res.p_values) == len(all_model_ids)
                assert len(mcs_res.included_names) >= 1
                for pv in mcs_res.p_values.values():
                    assert float(pv) >= min_boot_p, f"MCS p-value below floor in {ck}: {pv}"

                # Identify best candidate and best overall model inside this cell
                cand_idx = {cid: i for i, cid in enumerate(candidate_ids)}
                best_cand_cell = min(
                    candidate_ids,
                    key=lambda cid: (float(res.model_summaries[cid].brier_score), cand_idx[cid]),
                )
                best_overall_cell = min(
                    all_model_ids,
                    key=lambda mid: float(res.model_summaries[mid].brier_score),
                )

                mean_cal_br = float(np.mean([fd.cal_base_rate for fd in res.folds]))
                max_cb_corr = float(
                    max(fd.orthogonalizer.max_cross_block_abs_corr_train for fd in res.folds)
                )

                cell_payloads.append(
                    {
                        "cell_key": ck,
                        "estimand": estimand,
                        "universe": universe,
                        "horizon_bars": int(h),
                        "status": "EVALUATED",
                        "implement_authorized": False,
                        "round_trip_cost_bps": float(res.round_trip_cost_bps),
                        "n_symbols": int(res.n_symbols),
                        "symbols": list(res.symbols),
                        "n_panel_rows_total": int(res.n_panel_rows_total),
                        "exact_ties_excluded": int(res.exact_ties_excluded),
                        "misaligned_resolve_excluded": int(res.misaligned_resolve_excluded),
                        "n_folds": int(res.n_folds),
                        "embargo_bars": int(res.embargo_bars),
                        "effective_embargo_bars": int(res.embargo_bars),
                        "zero_label_overlap": bool(res.zero_label_overlap),
                        "n_oos_observations": int(res.n_oos_observations),
                        "n_oos_dates": int(res.n_oos_dates),
                        "oos_date_min": res.oos_dates[0] if res.oos_dates else None,
                        "oos_date_max": res.oos_dates[-1] if res.oos_dates else None,
                        "oos_base_rate": float(res.oos_base_rate),
                        "mean_train_base_rate": float(res.mean_train_base_rate),
                        "mean_cal_base_rate": mean_cal_br,
                        "oos_uncertainty": float(res.oos_base_rate * (1.0 - res.oos_base_rate)),
                        "orthogonalization_summary": {
                            "mean_effective_rank_pearson_before": res.mean_effective_rank_pearson_before,
                            "mean_effective_rank_pearson_after": res.mean_effective_rank_pearson_after,
                            "mean_effective_rank_gain_pearson": res.mean_effective_rank_gain_pearson,
                            "mean_effective_rank_spearman_before": res.mean_effective_rank_spearman_before,
                            "mean_effective_rank_spearman_after": res.mean_effective_rank_spearman_after,
                            "mean_effective_rank_gain_spearman": res.mean_effective_rank_gain_spearman,
                            "max_cross_block_abs_corr_train": max_cb_corr,
                        },
                        "ex_ante_train0_daily_brier_sigma": res.ex_ante_train0_daily_brier_sigma,
                        "ex_ante_train0_daily_bss_sigma": res.ex_ante_train0_daily_bss_sigma,
                        "best_candidate_in_cell": best_cand_cell,
                        "best_overall_model_in_cell": best_overall_cell,
                        "model_metrics": model_metrics_dict,
                        "pairwise_vs_baselines": pairwise_vs_baselines,
                        "spa_4candidates_by_baseline": spa_4cand_by_base,
                        "mcs_95_brier": {
                            "alpha": float(mcs_alpha),
                            "n_models": len(all_model_ids),
                            "n_boot": int(mcs_res.n_boot),
                            "effective_block_len": float(mcs_res.effective_block_len),
                            "included_names": list(mcs_res.included_names),
                            "eliminated_order": [all_model_ids[i] for i in mcs_res.eliminated_order],
                            "p_values": {k: float(v) for k, v in mcs_res.p_values.items()},
                        },
                        "folds": [fd.to_strict_json_dict() for fd in res.folds],
                    }
                )

    # 5. Strict 64-Hypothesis Exploratory Multiplicity Control (16 cells x 4 candidates)
    eval_cell_map = {c["cell_key"]: c for c in cell_payloads if c["status"] == "EVALUATED"}
    if eval_cell_keys:
        common_dates = sorted(
            set.intersection(*(set(cell_results_map[ck].oos_dates) for ck in eval_cell_keys))
        )
        hyp_names = [f"{ck}:{cid}" for ck in eval_cell_keys for cid in candidate_ids]

        rw_64_by_ref: dict[str, Any] = {}
        spa_64_by_ref: dict[str, Any] = {}
        for ref_id in baseline_ids:
            mat_64 = np.column_stack(
                [
                    np.asarray(
                        [
                            (
                                cell_daily_brier_by_date[ck][ref_id][d_s]
                                - cell_daily_brier_by_date[ck][cid][d_s]
                            )
                            * BRIER_TEST_SCALE
                            for d_s in common_dates
                        ],
                        dtype=np.float64,
                    )
                    for ck in eval_cell_keys
                    for cid in candidate_ids
                ]
            )
            rw_raw = romano_wolf_stepdown_pvals(
                mat_64,
                n_boot=n_boot,
                horizon_floor=max_h,
                seed=seed,
                names=hyp_names,
            )
            rw_64_by_ref[ref_id] = _clean_rw_result(rw_raw, min_p_bound=min_boot_p)
            spa_64_by_ref[ref_id] = _safe_spa(
                mat_64,
                n_boot=n_boot,
                horizon_floor=max_h,
                seed=seed,
                hypothesis_names=hyp_names,
            )

        # Within-estimand 32-hypothesis RW + SPA supplementary diagnostics
        by_estimand_32: dict[str, Any] = {}
        for est in estimands:
            est_keys = [ck for ck in eval_cell_keys if ck.startswith(f"{est}:")]
            if not est_keys:
                continue
            est_dates = sorted(
                set.intersection(*(set(cell_results_map[ck].oos_dates) for ck in est_keys))
            )
            est_hyps = [f"{ck}:{cid}" for ck in est_keys for cid in candidate_ids]
            est_rw: dict[str, Any] = {}
            est_spa: dict[str, Any] = {}
            for ref_id in baseline_ids:
                mat_est = np.column_stack(
                    [
                        np.asarray(
                            [
                                (
                                    cell_daily_brier_by_date[ck][ref_id][d_s]
                                    - cell_daily_brier_by_date[ck][cid][d_s]
                                )
                                * BRIER_TEST_SCALE
                                for d_s in est_dates
                            ],
                            dtype=np.float64,
                        )
                        for ck in est_keys
                        for cid in candidate_ids
                    ]
                )
                rw_e = romano_wolf_stepdown_pvals(
                    mat_est,
                    n_boot=n_boot,
                    horizon_floor=max_h,
                    seed=seed,
                    names=est_hyps,
                )
                est_rw[ref_id] = _clean_rw_result(rw_e, min_p_bound=min_boot_p)
                est_spa[ref_id] = _safe_spa(
                    mat_est,
                    n_boot=n_boot,
                    horizon_floor=max_h,
                    seed=seed,
                    hypothesis_names=est_hyps,
                )
            by_estimand_32[est] = {
                "n_hypotheses": len(est_hyps),
                "n_common_oos_dates": len(est_dates),
                "romano_wolf_by_reference": est_rw,
                "spa_by_reference": est_spa,
            }

        # Back-populate RW-64 p-values into each evaluated cell's pairwise & model_metrics blocks
        for ck in eval_cell_keys:
            c_obj = eval_cell_map[ck]
            est_c = c_obj["estimand"]
            for cid in candidate_ids:
                hk = f"{ck}:{cid}"
                p_map_64: dict[str, float] = {}
                for ref_id in baseline_ids:
                    p_adj = float(rw_64_by_ref[ref_id]["adjusted_p_values"][hk])
                    p_raw = float(rw_64_by_ref[ref_id]["raw_p_values"][hk])
                    t_rw = rw_64_by_ref[ref_id]["observed_t_stats"][hk]
                    pw_e = c_obj["pairwise_vs_baselines"][cid][ref_id]
                    pw_e["p_rw_64"] = p_adj
                    pw_e["p_rw_64_raw"] = p_raw
                    pw_e["p_romano_wolf_64"] = p_adj
                    pw_e["t_stat_rw_64"] = t_rw
                    if est_c in by_estimand_32:
                        pw_e["p_rw_32_estimand"] = float(
                            by_estimand_32[est_c]["romano_wolf_by_reference"][ref_id][
                                "adjusted_p_values"
                            ][hk]
                        )
                    p_map_64[ref_id] = p_adj
                c_obj["model_metrics"][cid]["p_rw_64_by_baseline"] = p_map_64
                c_obj["model_metrics"][cid]["p_rw_64_vs_const050"] = p_map_64.get("CONST_050", 1.0)

        # Pooled 7-model 95% MCS per horizon
        mcs_by_horizon: dict[str, Any] = {}
        for h in horizons:
            h_keys = [ck for ck in eval_cell_keys if ck.endswith(f":H{h}")]
            if not h_keys:
                continue
            h_dates = sorted(
                set.intersection(*(set(cell_results_map[ck].oos_dates) for ck in h_keys))
            )
            if len(h_dates) < 4:
                continue
            avg_cols = [
                np.mean(
                    np.column_stack(
                        [
                            [cell_daily_brier_by_date[ck][m_id][d_s] * BRIER_TEST_SCALE for d_s in h_dates]
                            for ck in h_keys
                        ]
                    ),
                    axis=1,
                )
                for m_id in all_model_ids
            ]
            mcs_h = model_confidence_set(
                np.column_stack(avg_cols),
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=all_model_ids,
            )
            for pv in mcs_h.p_values.values():
                assert float(pv) >= min_boot_p
            mcs_by_horizon[f"H{h}"] = {
                "horizon_bars": int(h),
                "alpha": float(mcs_alpha),
                "n_models": len(all_model_ids),
                "n_common_dates": len(h_dates),
                "cells_included": h_keys,
                "included_names": list(mcs_h.included_names),
                "eliminated_order": [all_model_ids[i] for i in mcs_h.eliminated_order],
                "p_values": {k: float(v) for k, v in mcs_h.p_values.items()},
            }

        joint_multiplicity_64: dict[str, Any] = {
            "n_hypotheses": len(hyp_names),
            "n_cells_evaluated": len(eval_cell_keys),
            "n_candidates": len(candidate_ids),
            "n_baselines": len(baseline_ids),
            "hypothesis_names": hyp_names,
            "n_common_oos_dates": len(common_dates),
            "common_oos_date_min": common_dates[0] if common_dates else None,
            "common_oos_date_max": common_dates[-1] if common_dates else None,
            "n_boot": int(n_boot),
            "horizon_floor": int(max_h),
            "seed": int(seed),
            "brier_test_scale": float(BRIER_TEST_SCALE),
            "alignment_documentation": (
                f"Strict whole-date calendar intersection across all {len(eval_cell_keys)} evaluated "
                f"(estimand, universe, H) cells ({len(common_dates)} synchronized OOS dates). "
                f"Each column stores (L_base(t) - L_cand(t)) * {BRIER_TEST_SCALE:.0f} (scale-invariant "
                f"daily Brier loss reduction). Romano-Wolf stepdown and Hansen SPA resample whole date "
                f"rows simultaneously via Politis-Romano stationary bootstrap with horizon_floor = {max_h}, "
                f"n_boot = {n_boot}, seed = {seed}."
            ),
            "romano_wolf_64_brier_by_reference": rw_64_by_ref,
            "spa_64_brier_by_reference": spa_64_by_ref,
            "within_estimand_32_by_estimand": by_estimand_32,
            "mcs_95_by_horizon_pooled": mcs_by_horizon,
        }
    else:
        joint_multiplicity_64 = {
            "n_hypotheses": 0,
            "n_cells_evaluated": 0,
            "n_candidates": len(candidate_ids),
            "n_baselines": len(baseline_ids),
            "hypothesis_names": [],
            "n_common_oos_dates": 0,
            "common_oos_date_min": None,
            "common_oos_date_max": None,
            "n_boot": int(n_boot),
            "horizon_floor": int(max_h),
            "seed": int(seed),
            "brier_test_scale": float(BRIER_TEST_SCALE),
            "alignment_documentation": "NO_EVALUATED_CELLS",
            "romano_wolf_64_brier_by_reference": {},
            "spa_64_brier_by_reference": {},
            "within_estimand_32_by_estimand": {},
            "mcs_95_by_horizon_pooled": {},
        }

    # Candidate ranking (transparent in-train_val exploratory selection, NOT confirmatory)
    cand_order = {cid: i for i, cid in enumerate(candidate_ids)}
    candidate_ranking: list[dict[str, Any]] = []
    for cid in candidate_ids:
        bs_vals = [float(eval_cell_map[ck]["model_metrics"][cid]["brier_score"]) for ck in eval_cell_keys]
        bss_c05 = [float(eval_cell_map[ck]["model_metrics"][cid]["bss_vs_const050"]) for ck in eval_cell_keys]
        bss_cbr = [float(eval_cell_map[ck]["model_metrics"][cid]["bss_vs_causal_base_rate"]) for ck in eval_cell_keys]
        bss_rs1 = [float(eval_cell_map[ck]["model_metrics"][cid]["bss_vs_simple_rs_1f"]) for ck in eval_cell_keys]
        ll_vals = [float(eval_cell_map[ck]["model_metrics"][cid]["log_loss"]) for ck in eval_cell_keys]
        mcs_hits = sum(
            1 for ck in eval_cell_keys if cid in eval_cell_map[ck]["mcs_95_brier"]["included_names"]
        )
        candidate_ranking.append(
            {
                "model_id": cid,
                "n_cells": len(eval_cell_keys),
                "mean_brier_across_cells": float(np.mean(bs_vals)) if bs_vals else math.nan,
                "mean_log_loss_across_cells": float(np.mean(ll_vals)) if ll_vals else math.nan,
                "mean_bss_vs_const050": float(np.mean(bss_c05)) if bss_c05 else math.nan,
                "max_bss_vs_const050": float(np.max(bss_c05)) if bss_c05 else math.nan,
                "min_bss_vs_const050": float(np.min(bss_c05)) if bss_c05 else math.nan,
                "mean_bss_vs_causal_base_rate": float(np.mean(bss_cbr)) if bss_cbr else math.nan,
                "mean_bss_vs_simple_rs_1f": float(np.mean(bss_rs1)) if bss_rs1 else math.nan,
                "cells_beating_const050": sum(1 for x in bss_c05 if x > 0.0),
                "cells_beating_const050_ge_mre": sum(1 for x in bss_c05 if x >= mre_bss),
                "cells_beating_causal_base_rate": sum(1 for x in bss_cbr if x > 0.0),
                "cells_beating_simple_rs_1f": sum(1 for x in bss_rs1 if x > 0.0),
                "cells_in_mcs_95": mcs_hits,
            }
        )

    candidate_ranking.sort(
        key=lambda r: (
            r["mean_brier_across_cells"] if math.isfinite(r["mean_brier_across_cells"]) else math.inf,
            cand_order[r["model_id"]],
        )
    )
    best_cand = candidate_ranking[0]["model_id"]

    # Base-rate centering audit (v2 vs DR-3 v1 bull bias)
    br_rows: list[dict[str, Any]] = []
    for ck in eval_cell_keys:
        c_obj = eval_cell_map[ck]
        v1_ref = _V1_REFERENCE_BY_UNI_H.get((c_obj["universe"], int(c_obj["horizon_bars"])), {})
        v1_br = v1_ref.get("base_rate")
        br_rows.append(
            {
                "cell_key": ck,
                "estimand": c_obj["estimand"],
                "universe": c_obj["universe"],
                "horizon_bars": c_obj["horizon_bars"],
                "n_oos_observations": c_obj["n_oos_observations"],
                "exact_ties_excluded": c_obj["exact_ties_excluded"],
                "mean_train_base_rate": c_obj["mean_train_base_rate"],
                "mean_cal_base_rate": c_obj["mean_cal_base_rate"],
                "oos_base_rate": c_obj["oos_base_rate"],
                "abs_dev_from_050_v2": abs(float(c_obj["oos_base_rate"]) - 0.50),
                "oos_uncertainty": c_obj["oos_uncertainty"],
                "v1_reference_base_rate": v1_br,
                "v1_reference_abs_dev_from_050": (
                    abs(float(v1_br) - 0.50) if v1_br is not None else None
                ),
                "v1_reference_drift_net_bps": v1_ref.get("drift_net_bps"),
            }
        )

    es_brs = [r["oos_base_rate"] for r in br_rows if r["estimand"] == "EXCESS_SIMPLE"]
    bh_brs = [r["oos_base_rate"] for r in br_rows if r["estimand"] == "BETA_HEDGED"]
    es_uncs = [r["oos_uncertainty"] for r in br_rows if r["estimand"] == "EXCESS_SIMPLE"]
    bh_uncs = [r["oos_uncertainty"] for r in br_rows if r["estimand"] == "BETA_HEDGED"]
    v1_devs = [
        float(r["v1_reference_abs_dev_from_050"])
        for r in br_rows
        if r["v1_reference_abs_dev_from_050"] is not None
    ]
    v2_devs = [float(r["abs_dev_from_050_v2"]) for r in br_rows]

    base_rate_centering_audit = {
        "by_cell": br_rows,
        "overall_summary": {
            "excess_simple_mean_oos_base_rate": float(np.mean(es_brs)) if es_brs else math.nan,
            "excess_simple_min_oos_base_rate": float(np.min(es_brs)) if es_brs else math.nan,
            "excess_simple_max_oos_base_rate": float(np.max(es_brs)) if es_brs else math.nan,
            "excess_simple_mean_uncertainty": float(np.mean(es_uncs)) if es_uncs else math.nan,
            "beta_hedged_mean_oos_base_rate": float(np.mean(bh_brs)) if bh_brs else math.nan,
            "beta_hedged_min_oos_base_rate": float(np.min(bh_brs)) if bh_brs else math.nan,
            "beta_hedged_max_oos_base_rate": float(np.max(bh_brs)) if bh_brs else math.nan,
            "beta_hedged_mean_uncertainty": float(np.mean(bh_uncs)) if bh_uncs else math.nan,
            "v2_mean_abs_dev_from_050": float(np.mean(v2_devs)) if v2_devs else math.nan,
            "v1_mean_abs_dev_from_050": float(np.mean(v1_devs)) if v1_devs else math.nan,
        },
    }

    # Orthogonalization & effective_rank gain audit
    ortho_rows: list[dict[str, Any]] = []
    for ck in eval_cell_keys:
        c_obj = eval_cell_map[ck]
        os_d = c_obj["orthogonalization_summary"]
        v1_n = _V1_REFERENCE_NEFF.get(c_obj["universe"], {})
        ortho_rows.append(
            {
                "cell_key": ck,
                "estimand": c_obj["estimand"],
                "universe": c_obj["universe"],
                "horizon_bars": c_obj["horizon_bars"],
                "n_folds": c_obj["n_folds"],
                "mean_pearson_neff_before": os_d["mean_effective_rank_pearson_before"],
                "mean_pearson_neff_after": os_d["mean_effective_rank_pearson_after"],
                "mean_pearson_neff_gain": os_d["mean_effective_rank_gain_pearson"],
                "mean_spearman_neff_before": os_d["mean_effective_rank_spearman_before"],
                "mean_spearman_neff_after": os_d["mean_effective_rank_spearman_after"],
                "mean_spearman_neff_gain": os_d["mean_effective_rank_gain_spearman"],
                "max_cross_block_abs_corr_train": os_d["max_cross_block_abs_corr_train"],
                "v1_reference_neff": v1_n.get("n_eff"),
            }
        )

    sp_bef = [float(r["mean_spearman_neff_before"]) for r in ortho_rows if r["mean_spearman_neff_before"] is not None]
    sp_aft = [float(r["mean_spearman_neff_after"]) for r in ortho_rows if r["mean_spearman_neff_after"] is not None]
    orthogonalization_audit = {
        "by_cell": ortho_rows,
        "v1_reference_by_universe": {k: dict(v) for k, v in _V1_REFERENCE_NEFF.items()},
        "overall_summary": {
            "mean_pearson_neff_before": float(np.mean([r["mean_pearson_neff_before"] for r in ortho_rows])) if ortho_rows else math.nan,
            "mean_pearson_neff_after": float(np.mean([r["mean_pearson_neff_after"] for r in ortho_rows])) if ortho_rows else math.nan,
            "mean_pearson_neff_gain": float(np.mean([r["mean_pearson_neff_gain"] for r in ortho_rows])) if ortho_rows else math.nan,
            "cells_with_positive_pearson_gain": sum(1 for r in ortho_rows if float(r["mean_pearson_neff_gain"]) > 0.0),
            "mean_spearman_neff_before": float(np.mean(sp_bef)) if sp_bef else math.nan,
            "mean_spearman_neff_after": float(np.mean(sp_aft)) if sp_aft else math.nan,
            "max_cross_block_abs_corr_train": (
                float(max(r["max_cross_block_abs_corr_train"] for r in ortho_rows))
                if ortho_rows
                else math.nan
            ),
        },
    }

    # Calibration ablation (raw vs Platt vs Isotonic vs TempShrink on Reliability & Resolution)
    cal_by_model: dict[str, Any] = {}
    for m_id in all_model_ids:
        ms_list = [eval_cell_map[ck]["model_metrics"][m_id] for ck in eval_cell_keys]
        max_resid = max(
            (
                max(
                    float(m["murphy_decomposition"]["identity_residual"]),
                    float(m["murphy_unrounded"]["identity_residual"]),
                    float(m["murphy_binned_3dp"]["identity_residual"]),
                )
                for m in ms_list
            ),
            default=0.0,
        )
        cal_by_model[m_id] = {
            "n_cells": len(ms_list),
            "mean_brier": float(np.mean([m["brier_score"] for m in ms_list])) if ms_list else math.nan,
            "mean_log_loss": float(np.mean([m["log_loss"] for m in ms_list])) if ms_list else math.nan,
            "mean_bss_vs_const050": float(np.mean([m["bss_vs_const050"] for m in ms_list])) if ms_list else math.nan,
            "mean_bss_vs_causal_base_rate": float(np.mean([m["bss_vs_causal_base_rate"] for m in ms_list])) if ms_list else math.nan,
            "mean_bss_vs_simple_rs_1f": float(np.mean([m["bss_vs_simple_rs_1f"] for m in ms_list])) if ms_list else math.nan,
            "mean_reliability_2dp": float(np.mean([m["murphy_decomposition"]["reliability"] for m in ms_list])) if ms_list else math.nan,
            "mean_resolution_2dp": float(np.mean([m["murphy_decomposition"]["resolution"] for m in ms_list])) if ms_list else math.nan,
            "mean_reliability_3dp": float(np.mean([m["murphy_binned_3dp"]["reliability"] for m in ms_list])) if ms_list else math.nan,
            "mean_resolution_3dp": float(np.mean([m["murphy_binned_3dp"]["resolution"] for m in ms_list])) if ms_list else math.nan,
            "mean_reliability_unrounded": float(np.mean([m["murphy_unrounded"]["reliability"] for m in ms_list])) if ms_list else math.nan,
            "mean_resolution_unrounded": float(np.mean([m["murphy_unrounded"]["resolution"] for m in ms_list])) if ms_list else math.nan,
            "max_identity_residual": float(max_resid),
            "mean_abs_dev_from_050": float(np.mean([m["mean_abs_dev_from_050"] for m in ms_list])) if ms_list else math.nan,
            "cells_res_gt_rel_2dp": sum(
                1
                for m in ms_list
                if float(m["murphy_decomposition"]["resolution"])
                > float(m["murphy_decomposition"]["reliability"])
            ),
            "cells_in_mcs_95": sum(
                1 for ck in eval_cell_keys if m_id in eval_cell_map[ck]["mcs_95_brier"]["included_names"]
            ),
        }

    ablation_pairs_spec = (
        ("platt_vs_raw", "v2a_ortho_raw", "v2b_ortho_platt"),
        ("isotonic_vs_raw", "v2a_ortho_raw", "v2c_ortho_isotonic_pava"),
        ("temp_shrink_vs_raw", "v2a_ortho_raw", "v2d_ortho_temp_shrink"),
        ("temp_shrink_vs_platt", "v2b_ortho_platt", "v2d_ortho_temp_shrink"),
        ("isotonic_vs_platt", "v2b_ortho_platt", "v2c_ortho_isotonic_pava"),
        ("best_cand_vs_simple_rs_1f", "SIMPLE_RS_SPY_1F", best_cand),
    )
    pairwise_cal_ablations: list[dict[str, Any]] = []
    for ab_id, m_from, m_to in ablation_pairs_spec:
        if m_from not in all_model_ids or m_to not in all_model_ids:
            continue
        b_gains: list[float] = []
        rel_reds: list[float] = []
        res_gains: list[float] = []
        by_c: dict[str, Any] = {}
        for ck in eval_cell_keys:
            res_c = cell_results_map[ck]
            h_c = res_c.horizon_bars
            d_b = res_c.daily_brier_by_model[m_from] - res_c.daily_brier_by_model[m_to]
            nw_ab = _scaled_newey_west(d_b, max_lag=max(h_c - 1, 1), scale=BRIER_TEST_SCALE)
            mf = eval_cell_map[ck]["model_metrics"][m_from]
            mt = eval_cell_map[ck]["model_metrics"][m_to]
            bg = float(mf["brier_score"]) - float(mt["brier_score"])
            rr = float(mf["murphy_decomposition"]["reliability"]) - float(mt["murphy_decomposition"]["reliability"])
            rg = float(mt["murphy_decomposition"]["resolution"]) - float(mf["murphy_decomposition"]["resolution"])
            b_gains.append(bg)
            rel_reds.append(rr)
            res_gains.append(rg)
            by_c[ck] = {
                "pooled_brier_gain": bg,
                "pooled_bss_gain_vs_050": 4.0 * bg,
                "reliability_reduction_2dp": rr,
                "resolution_gain_2dp": rg,
                "newey_west_t_stat": nw_ab["t_stat"],
            }
        pairwise_cal_ablations.append(
            {
                "ablation_id": ab_id,
                "from_model": m_from,
                "to_model": m_to,
                "n_cells": len(eval_cell_keys),
                "n_cells_improved_brier": sum(1 for x in b_gains if x > 0.0),
                "mean_brier_gain": float(np.mean(b_gains)) if b_gains else math.nan,
                "mean_bss_gain": float(4.0 * np.mean(b_gains)) if b_gains else math.nan,
                "mean_reliability_reduction_2dp": float(np.mean(rel_reds)) if rel_reds else math.nan,
                "mean_resolution_gain_2dp": float(np.mean(res_gains)) if res_gains else math.nan,
                "by_cell": by_c,
            }
        )

    platt_as: list[float] = []
    platt_bs: list[float] = []
    iso_knots: list[float] = []
    temp_ts: list[float] = []
    for ck in eval_cell_keys:
        for fd in cell_results_map[ck].folds:
            platt_as.append(float(fd.platt_calibrator.slope_a))
            platt_bs.append(float(fd.platt_calibrator.intercept_b))
            iso_knots.append(float(fd.isotonic_calibrator.x_knots.size))
            temp_ts.append(float(fd.temp_shrink_calibrator.temperature))

    calibration_ablation = {
        "by_model": cal_by_model,
        "pairwise_ablations": pairwise_cal_ablations,
        "fitted_parameters": {
            "platt_slope_a": _summary_distribution(platt_as),
            "platt_intercept_b": _summary_distribution(platt_bs),
            "isotonic_n_knots": _summary_distribution(iso_knots),
            "temp_shrink_T": _summary_distribution(temp_ts),
            "temp_shrink_fraction_at_upper_bound": (
                float(np.mean(np.asarray(temp_ts) >= temp_bounds[1] - 1e-6)) if temp_ts else math.nan
            ),
            "temp_shrink_fraction_gt_1": (
                float(np.mean(np.asarray(temp_ts) > 1.0 + 1e-6)) if temp_ts else math.nan
            ),
        },
    }

    # Selective abstention summary (tau in {0.00, 0.03, 0.05})
    def _agg_abst(entries: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        if not entries:
            return {"n_cells": 0}
        covs = [float(e["coverage"]) for e in entries]
        acts = [float(e["active_trade_rate"]) for e in entries]
        aurcs = [float(e["aurc"]) for e in entries if e.get("aurc") is not None]
        eaurcs = [float(e["e_aurc"]) for e in entries if e.get("e_aurc") is not None]
        bss_s = [float(e["bss_selective_vs_const050"]) for e in entries if e.get("bss_selective_vs_const050") is not None]
        cg = [float(e["conditional_gross_excess_bps"]) for e in entries if e.get("conditional_gross_excess_bps") is not None]
        cn = [float(e["conditional_net_excess_bps"]) for e in entries if e.get("conditional_net_excess_bps") is not None]
        pg = [float(e["portfolio_gross_excess_bps"]) for e in entries]
        pn = [float(e["portfolio_net_excess_bps"]) for e in entries]
        return {
            "n_cells": len(entries),
            "n_cells_with_selected_obs": len(bss_s),
            "mean_coverage": float(np.mean(covs)),
            "mean_active_trade_rate": float(np.mean(acts)),
            "mean_aurc": float(np.mean(aurcs)) if aurcs else math.nan,
            "mean_e_aurc": float(np.mean(eaurcs)) if eaurcs else math.nan,
            "mean_bss_selective_vs_const050": float(np.mean(bss_s)) if bss_s else math.nan,
            "mean_conditional_gross_bps": float(np.mean(cg)) if cg else math.nan,
            "mean_conditional_net_bps": float(np.mean(cn)) if cn else math.nan,
            "mean_portfolio_gross_bps": float(np.mean(pg)),
            "mean_portfolio_net_bps": float(np.mean(pn)),
            "n_cells_positive_portfolio_net_bps": sum(1 for x in pn if x > 0.0),
        }

    abst_by_model_tau: dict[str, dict[str, Any]] = {}
    abst_by_model_uni_tau: dict[str, dict[str, dict[str, Any]]] = {}
    tau_keys = tuple(f"{t:.2f}" for t in abstention_taus)
    for m_id in all_model_ids:
        abst_by_model_tau[m_id] = {}
        abst_by_model_uni_tau[m_id] = {}
        for tk in tau_keys:
            all_e = [
                eval_cell_map[ck]["model_metrics"][m_id]["abstention_by_tau"][tk]
                for ck in eval_cell_keys
                if tk in eval_cell_map[ck]["model_metrics"][m_id]["abstention_by_tau"]
            ]
            abst_by_model_tau[m_id][tk] = _agg_abst(all_e)
        for uni in V2_UNIVERSES_EVALUATED:
            u_keys = [ck for ck in eval_cell_keys if eval_cell_map[ck]["universe"] == uni]
            if not u_keys:
                continue
            abst_by_model_uni_tau[m_id][uni] = {
                tk: _agg_abst(
                    [
                        eval_cell_map[ck]["model_metrics"][m_id]["abstention_by_tau"][tk]
                        for ck in u_keys
                        if tk in eval_cell_map[ck]["model_metrics"][m_id]["abstention_by_tau"]
                    ]
                )
                for tk in tau_keys
            }

    selective_abstention_summary = {
        "taus": list(abstention_taus),
        "round_trip_cost_bps": dict(cost_bps_map),
        "by_model_and_tau": abst_by_model_tau,
        "by_model_universe_tau": abst_by_model_uni_tau,
    }

    # 6. Strictly Prospective Power / MDE Feasibility Diagnostics (M in {1, 2, 4, 8})
    power_by_cell: dict[str, Any] = {}
    max_wf_m1_pwr_cand = 0.0
    max_wf_m8_pwr_cand = 0.0
    max_ho_m1_pwr_cand = 0.0
    max_wf_m1_pwr_ex_ante = 0.0
    max_wf_m8_pwr_ex_ante = 0.0
    max_ho_m1_pwr_ex_ante = 0.0
    min_wf_m1_mde80_cand = math.inf
    min_ho_m1_mde80_cand = math.inf
    min_wf_m1_mde80_ex_ante = math.inf
    min_ho_m1_mde80_ex_ante = math.inf

    for ck in eval_cell_keys:
        res_c = cell_results_map[ck]
        h_c = int(res_c.horizon_bars)
        t_oos = int(res_c.n_oos_dates)
        lag_h = max(h_c - 1, 1)

        # Fallback unshrunk Fold-1 train sigma (BSS units)
        ex_ante_sig_raw = float(res_c.ex_ante_train0_daily_bss_sigma)
        v2a_d_bss = 4.0 * (
            res_c.daily_brier_by_model["CONST_050"] - res_c.daily_brier_by_model["v2a_ortho_raw"]
        )
        sig_v2a_oos, _, _, mult_v2a_hac = _compute_hac_multiplier(
            v2a_d_bss, max_lag=lag_h, scale=BRIER_TEST_SCALE
        )
        ex_ante_guard = False
        if not (math.isfinite(ex_ante_sig_raw) and ex_ante_sig_raw > 1e-12):
            ex_ante_sig_raw = sig_v2a_oos if (math.isfinite(sig_v2a_oos) and sig_v2a_oos > 1e-12) else 1e-3
            ex_ante_guard = True

        by_ref: dict[str, Any] = {}
        for ref_id in baseline_ids:
            d_bss = 4.0 * (
                res_c.daily_brier_by_model[ref_id] - res_c.daily_brier_by_model[best_cand]
            )
            sig_bss, var_iid_bss, omega_hac_bss, mult_hac = _compute_hac_multiplier(
                d_bss, max_lag=lag_h, scale=BRIER_TEST_SCALE
            )
            sig_guard = False
            if not (math.isfinite(sig_bss) and sig_bss > 1e-12):
                sig_bss = ex_ante_sig_raw
                sig_guard = True

            wf_map: dict[str, Any] = {}
            ho_map: dict[str, Any] = {}
            wf_ex_map: dict[str, Any] = {}
            ho_ex_map: dict[str, Any] = {}
            for m_fam in family_sizes_m:
                mk = f"M{m_fam}"
                wf_map[mk] = _build_power_mde_entry(
                    n_obs=t_oos,
                    sigma_bss=sig_bss,
                    mre_bss=mre_bss,
                    mre_brier=mre_brier,
                    alpha=alpha,
                    family_size_m=m_fam,
                    effective_n_multiplier=mult_hac,
                    degenerate_zero_sigma_guard=sig_guard,
                )
                ho_map[mk] = _build_power_mde_entry(
                    n_obs=holdout_sessions_nominal,
                    sigma_bss=sig_bss,
                    mre_bss=mre_bss,
                    mre_brier=mre_brier,
                    alpha=alpha,
                    family_size_m=m_fam,
                    effective_n_multiplier=mult_hac,
                    degenerate_zero_sigma_guard=sig_guard,
                )
                wf_ex_map[mk] = _build_power_mde_entry(
                    n_obs=t_oos,
                    sigma_bss=ex_ante_sig_raw,
                    mre_bss=mre_bss,
                    mre_brier=mre_brier,
                    alpha=alpha,
                    family_size_m=m_fam,
                    effective_n_multiplier=mult_v2a_hac,
                    degenerate_zero_sigma_guard=ex_ante_guard,
                )
                ho_ex_map[mk] = _build_power_mde_entry(
                    n_obs=holdout_sessions_nominal,
                    sigma_bss=ex_ante_sig_raw,
                    mre_bss=mre_bss,
                    mre_brier=mre_brier,
                    alpha=alpha,
                    family_size_m=m_fam,
                    effective_n_multiplier=mult_v2a_hac,
                    degenerate_zero_sigma_guard=ex_ante_guard,
                )

            if ref_id == "CONST_050":
                m_max_k = f"M{max(family_sizes_m)}"
                max_wf_m1_pwr_cand = max(max_wf_m1_pwr_cand, float(wf_map["M1"]["power_at_mre"]))
                max_wf_m8_pwr_cand = max(max_wf_m8_pwr_cand, float(wf_map[m_max_k]["power_at_mre"]))
                max_ho_m1_pwr_cand = max(max_ho_m1_pwr_cand, float(ho_map["M1"]["power_at_mre"]))
                min_wf_m1_mde80_cand = min(min_wf_m1_mde80_cand, float(wf_map["M1"]["mde_bss_power_080"]))
                min_ho_m1_mde80_cand = min(min_ho_m1_mde80_cand, float(ho_map["M1"]["mde_bss_power_080"]))

                max_wf_m1_pwr_ex_ante = max(max_wf_m1_pwr_ex_ante, float(wf_ex_map["M1"]["power_at_mre"]))
                max_wf_m8_pwr_ex_ante = max(max_wf_m8_pwr_ex_ante, float(wf_ex_map[m_max_k]["power_at_mre"]))
                max_ho_m1_pwr_ex_ante = max(max_ho_m1_pwr_ex_ante, float(ho_ex_map["M1"]["power_at_mre"]))
                min_wf_m1_mde80_ex_ante = min(min_wf_m1_mde80_ex_ante, float(wf_ex_map["M1"]["mde_bss_power_080"]))
                min_ho_m1_mde80_ex_ante = min(min_ho_m1_mde80_ex_ante, float(ho_ex_map["M1"]["mde_bss_power_080"]))

            by_ref[ref_id] = {
                "sigma_bss_oos": sig_bss,
                "sigma_brier_oos": 0.25 * sig_bss,
                "var_iid_bss": var_iid_bss,
                "omega_hac_bss": omega_hac_bss,
                "effective_n_multiplier_hac": mult_hac,
                "ex_ante_train0_sigma_bss": ex_ante_sig_raw,
                "ex_ante_train0_sigma_brier": 0.25 * ex_ante_sig_raw,
                "v2a_raw_oos_sigma_bss": sig_v2a_oos,
                "v2a_raw_hac_multiplier": mult_v2a_hac,
                "degenerate_zero_sigma_guard": sig_guard,
                "walkforward_scale": wf_map,
                "sealed_holdout_scale": ho_map,
                "walkforward_scale_ex_ante_train0": wf_ex_map,
                "sealed_holdout_scale_ex_ante_train0": ho_ex_map,
            }

        # Quick H-specific summary across all 4 candidates vs CONST_050 at M=1 (transparency on shrinkage)
        all_cand_m1: dict[str, Any] = {}
        for cid in candidate_ids:
            dc = 4.0 * (res_c.daily_brier_by_model["CONST_050"] - res_c.daily_brier_by_model[cid])
            sc, _, _, mc = _compute_hac_multiplier(dc, max_lag=lag_h, scale=BRIER_TEST_SCALE)
            if math.isfinite(sc) and sc > 1e-12:
                e_wf = _build_power_mde_entry(
                    n_obs=t_oos,
                    sigma_bss=sc,
                    mre_bss=mre_bss,
                    mre_brier=mre_brier,
                    alpha=alpha,
                    family_size_m=1,
                    effective_n_multiplier=mc,
                )
                e_ho = _build_power_mde_entry(
                    n_obs=holdout_sessions_nominal,
                    sigma_bss=sc,
                    mre_bss=mre_bss,
                    mre_brier=mre_brier,
                    alpha=alpha,
                    family_size_m=1,
                    effective_n_multiplier=mc,
                )
                all_cand_m1[cid] = {
                    "sigma_bss_oos": sc,
                    "effective_n_multiplier_hac": mc,
                    "wf_m1_power_at_mre": e_wf["power_at_mre"],
                    "wf_m1_mde_bss_080": e_wf["mde_bss_power_080"],
                    "holdout_m1_power_at_mre": e_ho["power_at_mre"],
                    "holdout_m1_mde_bss_080": e_ho["mde_bss_power_080"],
                }

        power_by_cell[ck] = {
            "estimand": res_c.estimand,
            "universe": res_c.universe,
            "horizon_bars": h_c,
            "n_oos_dates": t_oos,
            "by_reference": by_ref,
            "all_candidates_m1_vs_const050": all_cand_m1,
        }

    # Shrinkage-aware feasibility verdict (using ex-ante unshrunk sigma alongside candidate sigma)
    best_mean_dev = float(cal_by_model[best_cand]["mean_abs_dev_from_050"])
    if max_wf_m8_pwr_ex_ante >= 0.60 and max_ho_m1_pwr_ex_ante >= 0.60:
        feas_verdict = "POWERED_FOR_CONFIRMATORY_AT_MRE_0005"
    elif max_wf_m1_pwr_ex_ante >= 0.60:
        feas_verdict = "POWERED_ONLY_FOR_NARROW_M1_WALKFORWARD_UNDERPOWERED_HOLDOUT"
    elif max_wf_m1_pwr_cand >= 0.60 and best_mean_dev < 0.015:
        feas_verdict = "UNDERPOWERED_EX_ANTE_CANDIDATE_SIGMA_SHRUNK_TOWARD_050"
    else:
        feas_verdict = "UNDERPOWERED_AT_MRE_0005_BSS_ON_BOTH_WALKFORWARD_AND_HOLDOUT"

    feas_rationale = (
        f"Potencia prospectiva en `MRE = {mre_bss}` BSS (`{mre_brier}` Brier) vs `CONST_050` con corrección HAC: "
        f"para `{best_cand}` (`mean |p - 0.50| = {_fmt(best_mean_dev, '.4f')}`), la potencia máxima en `T_oos` es "
        f"{_fmt(max_wf_m1_pwr_cand, '.3f')} (`M=1`, mejor `MDE@0.80 = {_fmt(min_wf_m1_mde80_cand, '.5f')}`) y "
        f"{_fmt(max_wf_m8_pwr_cand, '.3f')} (`M={max(family_sizes_m)}`), y en holdout (`T={holdout_sessions_nominal}`) "
        f"{_fmt(max_ho_m1_pwr_cand, '.3f')} (`M=1`, mejor `MDE@0.80 = {_fmt(min_ho_m1_mde80_cand, '.5f')}`). "
        f"Usando la dispersión ex-ante sin contracción (Fold-1 `train` de `v2a_ortho_raw`), la potencia máxima es "
        f"{_fmt(max_wf_m1_pwr_ex_ante, '.3f')} (`M=1`, `T_oos`, mejor `MDE@0.80 = {_fmt(min_wf_m1_mde80_ex_ante, '.5f')}`), "
        f"{_fmt(max_wf_m8_pwr_ex_ante, '.3f')} (`M={max(family_sizes_m)}`, `T_oos`), y "
        f"{_fmt(max_ho_m1_pwr_ex_ante, '.3f')} (`M=1`, `T={holdout_sessions_nominal}`, mejor "
        f"`MDE@0.80 = {_fmt(min_ho_m1_mde80_ex_ante, '.5f')}`)."
    )

    power_mde_feasibility = {
        "is_prospective_only": True,
        "observed_effect_passed": False,
        "selection_warning": "IN_TRAIN_VAL_EXPLORATORY_SELECTION_NOT_CONFIRMATORY",
        "selection_criterion": "Lowest unweighted mean pooled Brier score (highest BSS vs CONST_050) across evaluated cells",
        "best_exploratory_candidate": best_cand,
        "candidate_ranking": candidate_ranking,
        "mre_bss": mre_bss,
        "mre_brier": mre_brier,
        "alpha": alpha,
        "target_power_levels": [0.80, 0.60],
        "family_sizes_evaluated": list(family_sizes_m),
        "references_evaluated": list(baseline_ids),
        "sealed_holdout_sessions": holdout_sessions_nominal,
        "hac_multiplier_formula": "max(1.0, omega_hac / var_iid) using Newey-West Bartlett lag = max(H - 1, 1)",
        "by_cell": power_by_cell,
        "confirmatory_feasibility_verdict": {
            "verdict": feas_verdict,
            "best_candidate_mean_abs_dev_from_050": best_mean_dev,
            "max_wf_m1_power_at_mre_candidate": max_wf_m1_pwr_cand,
            "max_wf_mmax_power_at_mre_candidate": max_wf_m8_pwr_cand,
            "max_holdout_m1_power_at_mre_candidate": max_ho_m1_pwr_cand,
            "min_wf_m1_mde80_bss_candidate": min_wf_m1_mde80_cand if math.isfinite(min_wf_m1_mde80_cand) else math.nan,
            "min_holdout_m1_mde80_bss_candidate": min_ho_m1_mde80_cand if math.isfinite(min_ho_m1_mde80_cand) else math.nan,
            "max_wf_m1_power_at_mre_ex_ante": max_wf_m1_pwr_ex_ante,
            "max_wf_mmax_power_at_mre_ex_ante": max_wf_m8_pwr_ex_ante,
            "max_holdout_m1_power_at_mre_ex_ante": max_ho_m1_pwr_ex_ante,
            "min_wf_m1_mde80_bss_ex_ante": min_wf_m1_mde80_ex_ante if math.isfinite(min_wf_m1_mde80_ex_ante) else math.nan,
            "min_holdout_m1_mde80_bss_ex_ante": min_ho_m1_mde80_ex_ante if math.isfinite(min_ho_m1_mde80_ex_ante) else math.nan,
            "rationale": feas_rationale,
        },
    }

    # 5-point scientific synthesis & reproducible DR-7 governance gate
    eval_cells_list = [eval_cell_map[ck] for ck in eval_cell_keys]
    exploratory_synthesis = _build_exploratory_synthesis(
        best_cand=best_cand,
        candidate_ranking=candidate_ranking,
        eval_cells=eval_cells_list,
        joint_64=joint_multiplicity_64,
        base_rate_audit=base_rate_centering_audit,
        ortho_audit=orthogonalization_audit,
        cal_ablation=calibration_ablation,
        abstention_summary=selective_abstention_summary,
        power_diag=power_mde_feasibility,
        alpha=alpha,
        mre_bss=mre_bss,
    )

    min_rw64_c05 = float(
        joint_multiplicity_64["romano_wolf_64_brier_by_reference"]
        .get("CONST_050", {})
        .get("min_adjusted_p_value", 1.0)
    )
    gov_decision = propose_reproducible_decision(
        manifest=manifest,
        fwer_p_value=min_rw64_c05,
        effect_size=float(candidate_ranking[0]["mean_bss_vs_const050"]),
        alpha=alpha,
        min_effect_size=mre_bss,
        pit_valid=dataset.pit_valid,
        dag_valid=dag_res.valid,
        truncation_passed=trunc_report.all_passed and trunc_report.max_abs_diff == 0.0,
        negative_controls_passed=True,
        allow_retrospective_exploratory=True,
    )
    assert gov_decision.decision == "BLOCKED_EXPLORATORY"
    assert gov_decision.implement_authorized is False

    # Record trial in ExperimentRegistry (deterministic timestamp from manifest, holdout untouched)
    with ExperimentRegistry(registry_path) as registry:
        registry.register_manifest(manifest)
        trial_num = registry.total_trials_count(experiment_id=manifest.experiment_id) + 1
        trial_id = f"{manifest.experiment_id}:trial:{trial_num:04d}"
        trial_rec = registry.record_trial(
            manifest,
            trial_id=trial_id,
            status="INCONCLUSIVE",
            metrics={
                "phase": "EXPLORATORY",
                "owner_engine": "DR-3",
                "implement_authorized": False,
                "best_exploratory_candidate": best_cand,
                "n_evaluated_cells": len(eval_cell_keys),
                "n_hypotheses_joint": joint_multiplicity_64["n_hypotheses"],
                "min_rw_64_vs_const050": min_rw64_c05,
                "data_snapshot_sha256": dataset.data_snapshot_sha256,
            },
            used_sealed_holdout=False,
            error_message="EXPLORATORY_PHASE_PROMOTION_BLOCKED_BY_GOVERNANCE",
            recorded_at_utc=manifest.created_at_utc,
        )
        holdout_consumed_after = registry.is_holdout_consumed(manifest.holdout_key)
        assert holdout_consumed_after is False

    # Build sanitized public audit dicts (zero local absolute paths)
    dataset_audit_public = dict(dataset.to_audit_dict())
    dataset_audit_public.pop("data_root_resolved", None)

    holdout_barrier_audit = dict(ha.to_strict_json_dict())
    holdout_barrier_audit.update(
        {
            "used_sealed_holdout": False,
            "is_holdout_consumed": False,
            "max_date_strictly_before_holdout": bool(
                (ha.max_ohlcv_trade_date is None or ha.max_ohlcv_trade_date < ho_start)
                and (ha.max_spy_trade_date is None or ha.max_spy_trade_date < ho_start)
            ),
            "zero_holdout_rows_verified": bool(
                ha.ohlcv_holdout_bars_loaded == 0
                and ha.spy_holdout_bars_loaded == 0
                and ha.splits_holdout_events_loaded == 0
                and ha.orats_iv30_rows_loaded == 0
                and ha.orats_iv30_holdout_rows_loaded == 0
            ),
            "spy_excluded_from_targets": bool(dataset_audit_public["spy_excluded_from_targets"]),
        }
    )

    unavailable_universes: dict[str, Any] = {}
    for u in universes:
        if dataset.universe_status.get(u) == "DATA_UNAVAILABLE":
            unavailable_universes[u] = {
                "status": "DATA_UNAVAILABLE",
                "reason": "DATA_UNAVAILABLE_ON_LOCAL_DISK_ZERO_SYNTHETIC_FABRICATION",
                "n_symbols": 0,
                "round_trip_cost_bps": float(cost_bps_map.get(u, V2_ROUND_TRIP_COST_BPS[u])),
                "estimands": list(estimands),
                "horizons": list(horizons),
            }

    trunc_audit_public = dict(trunc_report.to_strict_json_dict())
    trunc_audit_public["joint_symbol_and_spy_future_perturbed"] = True
    trunc_audit_public["columns_verified"] = [*V2_RAW_FEATURE_IDS, "beta_hat"]

    core_payload: dict[str, Any] = sanitize_strict_json(
        {
            "schema_version": "dr3_v2_exploratory_v1",
            "owner_engine": "DR-3",
            "experiment_id": manifest.experiment_id,
            "version": manifest.version,
            "phase": "EXPLORATORY",
            "implement_authorized": False,
            "used_sealed_holdout": False,
            "is_holdout_consumed": False,
            "manifest_sha256": prereg.manifest_sha256,
            "envelope_sha256": prereg.envelope_sha256,
            "code_git_commit_sha": prereg.code_git_commit_sha,
            "data_snapshot_version": prereg.data_snapshot_version,
            "trial_id": trial_rec.trial_id,
            "trial_report_sha256": trial_rec.report_sha256,
            "nominal_alpha": alpha,
            "target_power": target_power,
            "minimum_relevant_effect": mre_bss,
            "minimum_relevant_effect_brier": mre_brier,
            "train_window": list(manifest.train_window),
            "validation_window": list(manifest.validation_window),
            "sealed_holdout": list(manifest.sealed_holdout),
            "estimands": list(estimands),
            "universe_partitions": list(universes),
            "horizons": list(horizons),
            "feature_ids": list(manifest.feature_ids),
            "raw_feature_ids": list(V2_RAW_FEATURE_IDS),
            "resampling_config": {
                "n_boot": int(n_boot),
                "n_shifts": int(n_shifts),
                "random_seed": int(seed),
                "brier_test_scale": float(BRIER_TEST_SCALE),
            },
            "pit_valid": bool(dataset.pit_valid),
            "dag_valid": bool(dag_res.valid),
            "dag_audit": {
                "valid": bool(dag_res.valid),
                "node_count": len(dag_res.topological_order),
                "error_count": len(dag_res.errors),
                "topological_order": list(dag_res.topological_order),
                "cycle_nodes": list(dag_res.cycle_nodes),
            },
            "models": {
                "candidates": list(candidate_ids),
                "baselines": list(baseline_ids),
                "all_evaluated": list(all_model_ids),
            },
            "holdout_barrier_audit": holdout_barrier_audit,
            "dataset_audit": dataset_audit_public,
            "causal_truncation_audit": trunc_audit_public,
            "n_evaluated_cells": len(eval_cell_keys),
            "n_unavailable_cells": len(unavail_cell_keys),
            "evaluated_cell_keys": eval_cell_keys,
            "unavailable_cell_keys": unavail_cell_keys,
            "unavailable_universes": unavailable_universes,
            "cells": cell_payloads,
            "joint_multiplicity_64": joint_multiplicity_64,
            "base_rate_centering_audit": base_rate_centering_audit,
            "orthogonalization_audit": orthogonalization_audit,
            "calibration_ablation": calibration_ablation,
            "selective_abstention_summary": selective_abstention_summary,
            "power_mde_feasibility": power_mde_feasibility,
            "exploratory_synthesis": exploratory_synthesis,
            "governance_decision": {
                "decision": gov_decision.decision,
                "implement_authorized": gov_decision.implement_authorized,
                "reasons": list(gov_decision.reasons),
                "decision_sha256": gov_decision.decision_sha256,
            },
            "governance": dict(V2_GOVERNANCE_META),
        }
    )

    # Audit every resampling/multiplicity p-value recursively before hashing & writing
    _assert_recursive_pvalue_floor(
        core_payload,
        min_boot_p=1.0 / float(n_boot + 1),
        min_shift_p=1.0 / float(n_shifts + 1),
    )

    report_sha = compute_report_sha256(core_payload)
    full_report: dict[str, Any] = dict(core_payload)
    full_report["report_sha256"] = report_sha

    json_text = json.dumps(full_report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    md_text = _render_markdown_report(full_report)

    _assert_zero_local_paths_or_secrets(json_text, "dr3_v2_exploratory_report.json")
    _assert_zero_local_paths_or_secrets(md_text, "dr3_v2_exploratory_report.md")

    out_dir = Path(report_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "dr3_v2_exploratory_report.json").write_text(json_text, encoding="utf-8")
    (out_dir / "dr3_v2_exploratory_report.md").write_text(md_text, encoding="utf-8")

    return full_report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run DR-3 v2 exploratory market-neutral swing study on local PIT data."
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        required=True,
        help="Path to dr3_v2_exploratory_manifest.json",
    )
    parser.add_argument(
        "--report-dir",
        type=Path,
        required=True,
        help="Output directory for dr3_v2_exploratory_report.json and .md",
    )
    parser.add_argument(
        "--data-root",
        type=Path,
        default=None,
        help="Optional override for local avwap_oracle data root",
    )
    parser.add_argument(
        "--registry-path",
        type=str,
        default=":memory:",
        help="ExperimentRegistry DuckDB/SQLite path (default ':memory:')",
    )
    parser.add_argument(
        "--symbols",
        type=str,
        default=None,
        help="Optional comma-separated ticker subset for fast deterministic tests",
    )
    parser.add_argument(
        "--no-verify-snapshot-sha",
        action="store_true",
        help="Skip verifying data_snapshot_sha256 against manifest data_snapshot_version",
    )
    parser.add_argument(
        "--allow-small-sample-test-splits",
        action="store_true",
        help="Allow shrunk walk-forward windows strictly for tiny subset smoke tests",
    )
    parser.add_argument(
        "--n-boot",
        type=int,
        default=2000,
        help="Stationary bootstrap replicate count (default 2000)",
    )
    parser.add_argument(
        "--n-shifts",
        type=int,
        default=2000,
        help="Synchronized circular shift count (default 2000)",
    )
    args = parser.parse_args(argv)

    syms = (
        [s.strip().upper() for s in args.symbols.split(",") if s.strip()]
        if args.symbols
        else None
    )
    verify_sha: bool | None = False if args.no_verify_snapshot_sha else None

    report = run_v2_exploratory(
        manifest_path=args.manifest,
        report_dir=args.report_dir,
        data_root=args.data_root,
        registry_path=args.registry_path,
        symbols_filter=syms,
        verify_snapshot_sha=verify_sha,
        allow_small_sample_test_splits=bool(args.allow_small_sample_test_splits),
        n_boot=int(args.n_boot),
        n_shifts=int(args.n_shifts),
    )
    syn = report["exploratory_synthesis"]
    joint = report["joint_multiplicity_64"]
    print(
        f"[DR-3 V2 EXPLORATORY] experiment={report['experiment_id']} "
        f"phase={report['phase']} implement_authorized={report['implement_authorized']} "
        f"is_holdout_consumed={report['is_holdout_consumed']} "
        f"cells_evaluated={report['n_evaluated_cells']} "
        f"hypotheses={joint['n_hypotheses']} "
        f"best_exploratory={syn['best_exploratory_candidate']} "
        f"recommendation={syn['recommendation_code']} "
        f"report_sha256={report['report_sha256']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
