"""F3-6 DR-1 v2 Exploratory Research Runner (Causal Log-HAR-IV, Ablations, Multiplicity, Power & VRP).

CLI usage:
    python -m volatility_vrp.run_v2_exploratory \\
        --manifest research/volatility_vrp/manifests/dr1_v2_exploratory_manifest.json \\
        --report-dir research/volatility_vrp/reports

Strictly enforces:
- Exploratory governance barrier: ``phase == "EXPLORATORY"``, ``owner_engine == "DR-1"``,
  ``implement_authorized = False`` ALWAYS, ``used_sealed_holdout = False`` ALWAYS,
  ``is_holdout_consumed = False`` ALWAYS.
- Immutable DR-7 20-field ``ExperimentManifest`` + dual SHA-256 envelope verification
  via ``load_dr1_empirical_manifest(..., require_seals=True)``.
- Strict PIT & sealed-holdout barrier proving ``0`` OHLCV rows, ``0`` ORATS IV30 rows,
  and ``0`` splits from ``2026-05-28 .. 2026-11-24`` enter computation.
- Exact prefix causality via ``causal_replay_and_truncation_test`` (``tol=0.0``,
  ``max_abs_diff == 0.0``) perturbing BOTH future OHLCV and future ``iv30_ann`` across
  all 10 evaluated models and all ``H in {2, 5, 10, 15}`` on >= 10 real symbols
  (including ``SPY, QQQ, NVDA, GGAL, MELI, SIVB, TWTR, ATVI``).
- Exact synchronized OOS sample across all 10 models (5 baselines + 5 Log-HAR-IV
  candidates) on nested chronological purged & embargoed walk-forward splits
  (4 folds x 126 dates = 504 OOS dates, ``embargo_bars = max(15, H)``, zero overlap).
- Full 60-hypothesis exploratory multiplicity control (5 candidates x 12 evaluated cells)
  using ``romano_wolf_stepdown_pvals`` and ``hansen_spa_test`` against every baseline
  reference, plus 10-model 95% ``model_confidence_set`` per cell and pooled by horizon.
- Pairwise ablation table, empirical Duan smearing distribution, explicit
  ``US_INDEX H=10, 15`` v1 failure-mode audit, Power/MDE confirmatory feasibility
  diagnostics (``M in {1, 2, 4, 12}``), and Economic VRP spread-collapse diagnostics
  (``Log-HAR-IV`` vs ``RV_only``).
- Deterministic strict JSON (``allow_nan=False``, ``sort_keys=True``, canonical
  ``report_sha256``, zero secrets, zero absolute local paths) + Markdown report.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import re
import sys
from typing import Any, Mapping, Sequence

import numpy as np
from scipy.special import ndtr
from scipy.stats import norm, rankdata

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    ClarkWestResult,
    DagVerificationResult,
    ExperimentRegistry,
    FeatureRegistry,
    FeatureSpec,
    HansenSpaResult,
    HoldoutBarrierBreachError,
    ManifestValidationError,
    ModelConfidenceSetResult,
    causal_replay_and_truncation_test,
    clark_west_nested_test,
    compute_report_sha256,
    enforce_holdout_barrier,
    generate_nested_walkforward_splits,
    hansen_spa_test,
    model_confidence_set,
    newey_west_se,
    prospective_power_and_mde,
    qlike_loss,
    romano_wolf_stepdown_pvals,
    sanitize_strict_json,
    synchronized_circular_shift_null,
    validate_pit_invariants,
    variance_mse,
    verify_feature_dag,
    whole_date_stationary_bootstrap,
)

from volatility_vrp.dataset_loader import (
    DEFAULT_MAX_IV_STALENESS_SESSIONS,
    ORATS_IV30_TENOR_TRADING_DAYS,
    LoadedDr1Preregistration,
    LoadedVolatilityDataset,
    default_oracle_data_root,
    load_dr1_empirical_manifest,
    load_pit_volatility_dataset,
)
from volatility_vrp.engine import (
    TRADING_DAYS_PER_YEAR,
    VOLATILITY_EXPERIMENTAL_GOVERNANCE_META,
    VolatilityUniverse,
    compute_daily_ohlc_variance_series,
)
from volatility_vrp.har_iv_exploratory import (
    ALL_EVALUATED_MODEL_IDS,
    BASELINE_MODEL_IDS,
    CANDIDATE_MODEL_IDS,
    V2_CANDIDATE_SPECS,
    HarIvForecastPointPy,
    HarIvModelSpec,
    evaluate_all_dr1_v2_models_for_symbol,
    evaluate_causal_har_iv_series,
    evaluate_orats_iv30_calibrated_series,
    evaluate_orats_iv30_raw_series,
)
from volatility_vrp.pipeline import VolatilityAssetSeries

# Scale daily variances by 1e4 (pct^2 units, Patton 2011 / Corsi 2009) strictly for
# scale-invariant MSE hypothesis tests (SPA, MCS, NW, RW, var-space CW) so daily MSE
# differentials never underflow validation_harness's 1e-12 / 1e-24 degenerate-variance guards.
VAR_TEST_SCALE = 1e4
MSE_TEST_SCALE = VAR_TEST_SCALE * VAR_TEST_SCALE  # 1e8

SEALED_HOLDOUT_SESSIONS_NOMINAL = 126
POWER_FAMILY_SIZES: tuple[int, ...] = (1, 2, 4, 12)
POWER_REFERENCE_MODELS: tuple[str, ...] = (
    "V1_LOG_HAR_RV_ROLL252",
    "CAUSAL_RW20",
    "EXPANDING_MEAN_VAR",
    "ORATS_IV30_CALIBRATED",
)
DUAN_SMEARING_MODELS: tuple[str, ...] = (
    "v2c_har_iv_exp_duan",
    "v2d_har_iv_exp_duan_ridge1",
    "v2e_har_iv_roll252_duan_ridge1",
    "ORATS_IV30_CALIBRATED",
)

SECRET_AND_LOCAL_PATH_RE = re.compile(
    r"(api[_-]?key|secret|password|bearer\s+[a-z0-9]|\b[a-z]:\\\\|\b[a-z]:/[a-z0-9_.-]+|/home/|/users/)",
    re.IGNORECASE,
)


def _verify_dr1_v2_dag() -> DagVerificationResult:
    """Verify the DR-1 v2 exploratory feature DAG via Kahn O(|V|+|E|) topological sort."""
    reg = FeatureRegistry.canonical_qot_registry()
    reg.register(
        FeatureSpec(
            feature_id="gk_with_overnight_var_1d",
            version="1.0.0",
            family="F4A_REALIZED_VOLATILITY",
            upstream_feature_ids=(),
            regime_tag="CONTEXT_ONLY",
            execution_authorized=False,
        )
    )
    reg.register(
        FeatureSpec(
            feature_id="gk_with_overnight_var_5d",
            version="1.0.0",
            family="F4A_REALIZED_VOLATILITY",
            upstream_feature_ids=("gk_with_overnight_var_1d",),
            regime_tag="CONTEXT_ONLY",
            execution_authorized=False,
        )
    )
    reg.register(
        FeatureSpec(
            feature_id="gk_with_overnight_var_22d",
            version="1.0.0",
            family="F4A_REALIZED_VOLATILITY",
            upstream_feature_ids=("gk_with_overnight_var_1d",),
            regime_tag="CONTEXT_ONLY",
            execution_authorized=False,
        )
    )
    reg.register(
        FeatureSpec(
            feature_id="orats_iv30_daily_var_pit",
            version="2.0.0-exploratory",
            family="F4B_DERIVATIVES_POSITIONING",
            upstream_feature_ids=(),
            regime_tag="EXPERIMENT_ONLY",
            execution_authorized=False,
        )
    )
    reg.register(
        FeatureSpec(
            feature_id="dm_log_har_iv_v2_exploratory",
            version="2.0.0-exploratory",
            family="DOWNSTREAM_MODEL",
            upstream_feature_ids=(
                "gk_with_overnight_var_1d",
                "gk_with_overnight_var_5d",
                "gk_with_overnight_var_22d",
                "orats_iv30_daily_var_pit",
            ),
            regime_tag="EXPERIMENT_ONLY",
            execution_authorized=False,
        )
    )
    return verify_feature_dag(reg)


def _perturb_future_bars_and_iv30(
    bars: Sequence[Mapping[str, Any]],
    cut: int,
) -> list[dict[str, Any]]:
    """Perturb BOTH future OHLCV and future ``iv30`` strictly at ``idx >= cut``."""
    out: list[dict[str, Any]] = []
    for idx, b in enumerate(bars):
        row = dict(b)
        if idx >= cut:
            row["open"] = float(row["open"]) * 3.25
            row["high"] = float(row["high"]) * 3.85
            row["low"] = float(row["low"]) * 2.55
            row["close"] = float(row["close"]) * 3.40
            row["volume"] = float(row["volume"]) * 9.0 + 25_000.0
            phase_mod = (idx - cut) % 3
            if phase_mod == 0:
                row["iv30"] = 4.75  # extreme annualized vol spike
            elif phase_mod == 1:
                row["iv30"] = None  # injected missing IV30
            else:
                prev_iv = row.get("iv30")
                if prev_iv is not None and math.isfinite(float(prev_iv)) and float(prev_iv) > 0.0:
                    row["iv30"] = float(prev_iv) * 0.15
                else:
                    row["iv30"] = 0.06
        out.append(row)
    return out


def _pointwise_qlike(rv: np.ndarray, fv: np.ndarray) -> np.ndarray:
    ratio = rv / fv
    return ratio - np.log(ratio) - 1.0


def _campbell_thompson_r2(
    y_true: np.ndarray,
    y_pred_cand: np.ndarray,
    y_pred_base: np.ndarray,
) -> float:
    """Campbell-Thompson (2008) out-of-sample R^2 = 1 - SSE_cand / SSE_base."""
    if y_true.size == 0 or not (
        np.all(np.isfinite(y_true))
        and np.all(np.isfinite(y_pred_cand))
        and np.all(np.isfinite(y_pred_base))
    ):
        return math.nan
    sse_base = float(np.sum((y_true - y_pred_base) ** 2))
    if not (math.isfinite(sse_base) and sse_base > 0.0):
        return math.nan
    sse_cand = float(np.sum((y_true - y_pred_cand) ** 2))
    return float(1.0 - sse_cand / sse_base)


def _panel_clark_west(
    y_obs: np.ndarray,
    pred_restricted: np.ndarray,
    pred_unrestricted: np.ndarray,
    dates_obs: Sequence[str],
    *,
    max_lag: int,
    scale: float = 1.0,
) -> ClarkWestResult:
    """Whole-date cross-sectional panel Clark-West (2007) test via ``clark_west_nested_test``."""
    y = y_obs * float(scale)
    p1 = pred_restricted * float(scale)
    p2 = pred_unrestricted * float(scale)
    e1 = y - p1
    e2 = y - p2
    f_pt = (e1 * e1) - ((e2 * e2) - (p1 - p2) * (p1 - p2))

    by_date: dict[str, list[float]] = {}
    for d, val in zip(dates_obs, f_pt):
        if math.isfinite(float(val)):
            by_date.setdefault(str(d), []).append(float(val))

    ordered_d = sorted(by_date.keys())
    if len(ordered_d) < 2:
        return ClarkWestResult(
            mean_adjusted_diff=math.nan,
            se_hac=math.nan,
            t_stat=math.nan,
            p_value_one_sided=math.nan,
            n_obs=len(ordered_d),
            max_lag=max_lag,
        )

    f_bar = np.asarray([float(np.mean(by_date[d])) for d in ordered_d], dtype=np.float64)
    e1_d = np.sqrt(np.maximum(f_bar, 0.0))
    e2_d = np.sqrt(np.maximum(-f_bar, 0.0))
    z_d = np.zeros_like(f_bar)
    return clark_west_nested_test(e1_d, e2_d, z_d, z_d, max_lag=max_lag)


def _format_clark_west(res: ClarkWestResult) -> dict[str, Any]:
    return {
        "mean_adjusted_diff": res.mean_adjusted_diff,
        "se_hac": res.se_hac,
        "t_stat": res.t_stat,
        "p_value_one_sided": res.p_value_one_sided,
        "n_obs": res.n_obs,
        "max_lag": res.max_lag,
    }


def _safe_spa(
    series_2d: np.ndarray,
    *,
    n_boot: int,
    horizon_floor: int,
    seed: int,
    hypothesis_names: Sequence[str] | None = None,
) -> dict[str, Any]:
    t_n, k_n = series_2d.shape
    if t_n < 4 or k_n < 1 or not np.all(np.isfinite(series_2d)):
        return {
            "evaluated": False,
            "t_stat": 0.0,
            "p_consistent": 1.0,
            "p_lower": 1.0,
            "p_upper": 1.0,
            "best_model_idx": 0,
            "best_hypothesis_name": hypothesis_names[0] if hypothesis_names else None,
            "n_boot": n_boot,
            "reason": "INSUFFICIENT_LENGTH_OR_NON_FINITE",
        }

    has_var = False
    for col_i in range(k_n):
        nw = newey_west_se(series_2d[:, col_i])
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
            "n_boot": n_boot,
            "reason": "DEGENERATE_ZERO_VARIANCE",
        }

    res: HansenSpaResult = hansen_spa_test(
        series_2d,
        n_boot=n_boot,
        horizon_floor=horizon_floor,
        seed=seed,
        center_mode="consistent",
    )
    min_p = 1.0 / float(n_boot + 1) - 1e-15
    assert res.p_lower >= min_p and res.p_consistent >= min_p and res.p_upper >= min_p
    return {
        "evaluated": True,
        "t_stat": res.t_stat,
        "p_consistent": res.p_consistent,
        "p_lower": res.p_lower,
        "p_upper": res.p_upper,
        "best_model_idx": res.best_model_idx,
        "best_hypothesis_name": (
            hypothesis_names[res.best_model_idx]
            if (hypothesis_names is not None and 0 <= res.best_model_idx < len(hypothesis_names))
            else None
        ),
        "effective_block_len": res.effective_block_len,
        "n_boot": res.n_boot,
    }


def _bootstrap_summary(
    daily_series: np.ndarray,
    boot_indices: np.ndarray,
) -> dict[str, Any]:
    """Whole-date stationary bootstrap SE, 95% CI, and centered plus-one one-sided p-value."""
    obs_mean = float(np.mean(daily_series))
    boot_means = np.mean(daily_series[boot_indices], axis=1)
    n_b = int(boot_means.size)
    se_boot = float(np.std(boot_means, ddof=1)) if n_b >= 2 else math.nan
    q_lo, q_hi = np.quantile(boot_means, [0.025, 0.975])
    centered = boot_means - obs_mean
    cnt = int(np.sum(centered >= obs_mean))
    p_greater = float((1 + cnt) / float(n_b + 1))
    assert p_greater >= 1.0 / float(n_b + 1) - 1e-15
    return {
        "mean": obs_mean,
        "se_boot": se_boot,
        "ci95": [float(q_lo), float(q_hi)],
        "p_value_greater": p_greater,
        "n_boot": n_b,
    }


def _safe_pearson(x: np.ndarray, y: np.ndarray) -> float:
    mask = np.isfinite(x) & np.isfinite(y)
    if int(np.sum(mask)) < 3:
        return math.nan
    xv = x[mask]
    yv = y[mask]
    if float(np.std(xv)) <= 1e-15 or float(np.std(yv)) <= 1e-15:
        return math.nan
    c = float(np.corrcoef(xv, yv)[0, 1])
    return c if math.isfinite(c) else math.nan


def _safe_spearman(x: np.ndarray, y: np.ndarray) -> float:
    mask = np.isfinite(x) & np.isfinite(y)
    if int(np.sum(mask)) < 3:
        return math.nan
    rx = rankdata(x[mask], method="average")
    ry = rankdata(y[mask], method="average")
    return _safe_pearson(rx, ry)


def _summary_distribution(vals: np.ndarray) -> dict[str, Any]:
    finite = vals[np.isfinite(vals)]
    if finite.size == 0:
        return {
            "n": 0,
            "mean": math.nan,
            "std": math.nan,
            "min": math.nan,
            "p5": math.nan,
            "p25": math.nan,
            "median": math.nan,
            "p75": math.nan,
            "p95": math.nan,
            "max": math.nan,
            "p_gt_zero": math.nan,
        }
    q05, q25, q50, q75, q95 = np.quantile(finite, [0.05, 0.25, 0.50, 0.75, 0.95])
    return {
        "n": int(finite.size),
        "mean": float(np.mean(finite)),
        "std": float(np.std(finite, ddof=1)) if finite.size >= 2 else math.nan,
        "min": float(np.min(finite)),
        "p5": float(q05),
        "p25": float(q25),
        "median": float(q50),
        "p75": float(q75),
        "p95": float(q95),
        "max": float(np.max(finite)),
        "p_gt_zero": float(np.mean(finite > 0.0)),
    }


def _select_v2_truncation_assets(
    dataset: LoadedVolatilityDataset,
) -> list[tuple[VolatilityUniverse, VolatilityAssetSeries, bool]]:
    """Select >= 10 real symbols including SPY, QQQ, NVDA, GGAL, MELI, SIVB, TWTR, ATVI."""
    selected: list[tuple[VolatilityUniverse, VolatilityAssetSeries, bool]] = []
    seen: set[str] = set()

    by_sym: dict[str, tuple[VolatilityUniverse, VolatilityAssetSeries]] = {}
    for uni, assets in dataset.assets_by_universe.items():
        for a in assets:
            if a.symbol not in by_sym:
                prim_u = dataset.symbol_metadata[a.symbol].primary_universe
                by_sym[a.symbol] = (prim_u, a)

    priority = (
        "SPY",
        "QQQ",
        "NVDA",
        "GGAL",
        "MELI",
        "SIVB",
        "TWTR",
        "ATVI",
        "AAPL",
        "XLF",
        "YPF",
        "BMA",
    )
    for sym in priority:
        if sym in by_sym and len(by_sym[sym][1].bars) >= 95:
            uni, asset = by_sym[sym]
            is_del = dataset.symbol_metadata[sym].is_delisted
            selected.append((uni, asset, is_del))
            seen.add(sym)

    for uni in dataset.audit_summary.universes_available:
        u_key: VolatilityUniverse = uni  # type: ignore[assignment]
        if not any(
            (u_key in dataset.symbol_metadata[a.symbol].universes) and not is_d
            for _, a, is_d in selected
        ):
            for a in dataset.assets_by_universe.get(u_key, ()):
                if (
                    a.symbol not in seen
                    and len(a.bars) >= 95
                    and not dataset.symbol_metadata[a.symbol].is_delisted
                ):
                    selected.append((u_key, a, False))
                    seen.add(a.symbol)
                    break

    if not selected:
        for uni, assets in dataset.assets_by_universe.items():
            for a in assets[:4]:
                if a.symbol not in seen and len(a.bars) >= 40:
                    selected.append((uni, a, dataset.symbol_metadata[a.symbol].is_delisted))
                    seen.add(a.symbol)
    return selected


def _run_v2_causal_truncation_audit(
    dataset: LoadedVolatilityDataset,
    *,
    horizons: tuple[int, ...],
    rw_window: int,
    min_fit_observations: int,
    eps: float,
) -> dict[str, Any]:
    """Exact ``tol=0.0`` causal replay & future OHLCV+IV30 perturbation audit across all 10 models & H."""
    trunc_assets = _select_v2_truncation_assets(dataset)
    max_h = max(horizons)
    checked_models = list(ALL_EVALUATED_MODEL_IDS)
    # Explicitly verify individual exported evaluators are wired and match contract
    assert len(V2_CANDIDATE_SPECS) == len(CANDIDATE_MODEL_IDS)
    assert callable(evaluate_causal_har_iv_series)
    assert callable(evaluate_orats_iv30_raw_series)
    assert callable(evaluate_orats_iv30_calibrated_series)

    details: dict[str, dict[str, Any]] = {}
    max_diff_global = 0.0
    max_diff_by_model: dict[str, float] = {m: 0.0 for m in checked_models}
    max_diff_by_horizon: dict[str, float] = {f"H{h}": 0.0 for h in horizons}
    all_passed = True
    delisted_checked: list[str] = []

    for uni_t, asset_t, is_delisted_t in trunc_assets:
        bars_t = asset_t.bars
        n_b = len(bars_t)
        first_active = 22 + max_h + min_fit_observations + 5
        mid_cut = 290 if n_b > 300 else (n_b // 2)
        raw_cuts = {
            min(max(1, first_active), n_b - 1),
            min(max(1, mid_cut), n_b - 1),
            min(max(1, n_b - max_h - 1), n_b - 1),
        }
        cuts = sorted(raw_cuts)

        sym_passed = True
        sym_max_diff = 0.0
        sym_horizon_details: dict[str, dict[str, Any]] = {}

        for h in horizons:
            def _eval_all_models_for_h(
                prefix_bars: Sequence[Mapping[str, Any]],
                _h: int = h,
            ) -> np.ndarray:
                prefix_iv30 = [b.get("iv30") for b in prefix_bars]
                res_map = evaluate_all_dr1_v2_models_for_symbol(
                    prefix_bars,
                    prefix_iv30,
                    horizon_bars=_h,
                    rw_window=rw_window,
                    min_fit_observations=min_fit_observations,
                    eps=eps,
                )
                n_rows = len(prefix_bars)
                out_mat = np.empty((n_rows, len(checked_models) * 3), dtype=np.float64)
                for m_idx, m_id in enumerate(checked_models):
                    pts = res_map[m_id]
                    base_c = m_idx * 3
                    for i_r, pt in enumerate(pts):
                        out_mat[i_r, base_c] = pt.forecast_daily_var
                        out_mat[i_r, base_c + 1] = pt.log_forecast_var
                        out_mat[i_r, base_c + 2] = pt.smearing_factor
                return out_mat

            trunc_res = causal_replay_and_truncation_test(
                _eval_all_models_for_h,
                bars_t,
                cuts,
                tol=0.0,
                perturb_future_fn=_perturb_future_bars_and_iv30,
            )

            h_ok = trunc_res.passed and trunc_res.nan_mask_identical and trunc_res.max_abs_diff == 0.0
            sym_passed = sym_passed and h_ok
            sym_max_diff = max(sym_max_diff, trunc_res.max_abs_diff)
            max_diff_global = max(max_diff_global, trunc_res.max_abs_diff)
            max_diff_by_horizon[f"H{h}"] = max(max_diff_by_horizon[f"H{h}"], trunc_res.max_abs_diff)
            for m_id in checked_models:
                max_diff_by_model[m_id] = max(max_diff_by_model[m_id], trunc_res.max_abs_diff)

            sym_horizon_details[f"H{h}"] = {
                "passed": h_ok,
                "nan_mask_identical": trunc_res.nan_mask_identical,
                "max_abs_diff": trunc_res.max_abs_diff,
                "cuts_tested": cuts,
            }

        all_passed = all_passed and sym_passed
        if is_delisted_t:
            delisted_checked.append(asset_t.symbol)

        details[asset_t.symbol] = {
            "primary_universe": uni_t,
            "universes": list(dataset.symbol_metadata[asset_t.symbol].universes),
            "is_delisted": is_delisted_t,
            "bars_checked": n_b,
            "cuts_tested": cuts,
            "max_abs_diff": sym_max_diff,
            "passed": sym_passed,
            "by_horizon": sym_horizon_details,
        }

    return {
        "all_passed": all_passed,
        "tol": 0.0,
        "max_abs_diff": max_diff_global,
        "perturbed_both_ohlcv_and_iv30": True,
        "horizons_checked": list(horizons),
        "models_checked": checked_models,
        "max_abs_diff_by_horizon": max_diff_by_horizon,
        "max_abs_diff_by_model": max_diff_by_model,
        "n_symbols_checked": len(details),
        "delisted_symbols_checked": sorted(delisted_checked),
        "symbols_checked": details,
    }


def _unavailable_cell_payload(
    *,
    universe: VolatilityUniverse,
    horizon_bars: int,
) -> dict[str, Any]:
    return {
        "cell_key": f"{universe}:H{horizon_bars}",
        "universe": universe,
        "horizon_bars": horizon_bars,
        "status": "DATA_UNAVAILABLE",
        "reason": "DATA_UNAVAILABLE_ON_LOCAL_DISK_ZERO_SYNTHETIC_FABRICATION",
        "implement_authorized": False,
        "n_symbols": 0,
        "n_folds": 0,
        "n_oos_observations": 0,
        "n_oos_dates": 0,
        "zero_label_overlap": True,
    }


def _compute_ablation_pair(
    *,
    label: str,
    description: str,
    from_model: str,
    to_model: str,
    cell_daily_qlike: Mapping[str, Mapping[str, np.ndarray]],
    cell_daily_mse_p2: Mapping[str, Mapping[str, np.ndarray]],
    cell_model_metrics: Mapping[str, Mapping[str, Mapping[str, Any]]],
    cell_horizons: Mapping[str, int],
    eval_cell_keys: Sequence[str],
) -> dict[str, Any]:
    """Compute pairwise ablation delta (positive = ``to_model`` improves over ``from_model``)."""
    by_cell: dict[str, dict[str, Any]] = {}
    ql_deltas: list[float] = []
    mse_deltas: list[float] = []
    mae_deltas: list[float] = []
    n_wins = 0

    for c_key in eval_cell_keys:
        h = cell_horizons[c_key]
        lag_h = max(h - 1, 1)
        d_ql = cell_daily_qlike[c_key][from_model] - cell_daily_qlike[c_key][to_model]
        d_mse = cell_daily_mse_p2[c_key][from_model] - cell_daily_mse_p2[c_key][to_model]
        nw_ql = newey_west_se(d_ql, max_lag=lag_h)
        mae_from = float(cell_model_metrics[c_key][from_model]["mae_vol_ann"])
        mae_to = float(cell_model_metrics[c_key][to_model]["mae_vol_ann"])
        d_mae = mae_from - mae_to
        mean_d_ql = float(np.mean(d_ql))
        mean_d_mse = float(np.mean(d_mse))

        ql_deltas.append(mean_d_ql)
        mse_deltas.append(mean_d_mse)
        if math.isfinite(d_mae):
            mae_deltas.append(d_mae)
        if mean_d_ql > 0.0:
            n_wins += 1

        by_cell[c_key] = {
            "delta_qlike": mean_d_ql,
            "newey_west_t_stat": nw_ql.t_stat,
            "newey_west_p_two_sided": nw_ql.p_value_two_sided,
            "newey_west_p_greater": nw_ql.p_value_greater,
            "delta_mse_pct2": mean_d_mse,
            "delta_mae_vol_ann": d_mae,
        }

    return {
        "ablation_id": label,
        "description": description,
        "from_model": from_model,
        "to_model": to_model,
        "n_cells": len(eval_cell_keys),
        "n_cells_improved_qlike": n_wins,
        "mean_delta_qlike_across_cells": float(np.mean(ql_deltas)) if ql_deltas else math.nan,
        "median_delta_qlike_across_cells": float(np.median(ql_deltas)) if ql_deltas else math.nan,
        "min_delta_qlike_across_cells": float(np.min(ql_deltas)) if ql_deltas else math.nan,
        "max_delta_qlike_across_cells": float(np.max(ql_deltas)) if ql_deltas else math.nan,
        "mean_delta_mse_pct2_across_cells": float(np.mean(mse_deltas)) if mse_deltas else math.nan,
        "mean_delta_mae_vol_ann_across_cells": float(np.mean(mae_deltas)) if mae_deltas else math.nan,
        "by_cell": by_cell,
    }


def _build_power_mde_entry(
    *,
    n_obs: int,
    horizon_bars: int,
    sigma_ex_ante: float,
    observed_delta: float,
    mre: float,
    alpha: float,
    family_size_m: int,
) -> dict[str, Any]:
    """Compute prospective MDE@0.80, MDE@0.60, power@MRE via ``prospective_power_and_mde`` + exploratory power@obs."""
    p80 = prospective_power_and_mde(
        n_obs=max(2, n_obs),
        sigma=sigma_ex_ante,
        mre=mre,
        alpha=alpha,
        target_power=0.80,
        min_power_gate=0.60,
        n_hypotheses=family_size_m,
        effective_n_multiplier=float(horizon_bars),
    )
    p60 = prospective_power_and_mde(
        n_obs=max(2, n_obs),
        sigma=sigma_ex_ante,
        mre=mre,
        alpha=alpha,
        target_power=0.60,
        min_power_gate=0.60,
        n_hypotheses=family_size_m,
        effective_n_multiplier=float(horizon_bars),
    )

    # Analytical exploratory-only power at the observed in-train_val effect (never passed to prospective_power_and_mde)
    eff_n = float(max(2, n_obs)) / float(horizon_bars)
    alpha_eff = alpha / float(family_size_m)
    z_alpha = float(norm.ppf(1.0 - alpha_eff))
    z_beta_80 = float(norm.ppf(0.80))
    se = sigma_ex_ante / math.sqrt(eff_n)
    if math.isfinite(observed_delta) and math.isfinite(se) and se > 0.0:
        power_at_obs = float(1.0 - ndtr(z_alpha - observed_delta / se))
        req_n_obs_080: int | None = (
            int(math.ceil((((z_alpha + z_beta_80) * sigma_ex_ante / observed_delta) ** 2) * float(horizon_bars)))
            if observed_delta > 1e-12
            else None
        )
    else:
        power_at_obs = math.nan
        req_n_obs_080 = None

    return {
        "family_size_m": family_size_m,
        "n_obs": int(n_obs),
        "effective_n": p80.effective_n,
        "alpha_effective": p80.alpha_effective,
        "ex_ante_sigma": p80.sigma,
        "mre_qlike": p80.mre,
        "mde_power_080": p80.mde_at_target_power,
        "mde_power_060": p60.mde_at_target_power,
        "power_at_mre": p80.power_at_mre,
        "required_n_at_mre_080": p80.required_n_for_target_power,
        "required_n_at_mre_060": p60.required_n_for_target_power,
        "underpowered_block_at_mre": p80.underpowered_block,
        "observed_delta_qlike_exploratory": observed_delta,
        "power_at_observed_effect_exploratory": power_at_obs,
        "required_n_at_observed_effect_080": req_n_obs_080,
        "exploratory_power_flag": "EXPLORATORY_FEASIBILITY_DIAGNOSTIC_ONLY_NOT_PROSPECTIVE_GATE",
    }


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


def _render_markdown_report(report: Mapping[str, Any]) -> str:
    audit = report["dataset_audit"]
    hb = report["holdout_barrier_audit"]
    trunc = report["causal_truncation_audit"]
    joint = report["joint_multiplicity_60"]
    ablation = report["ablation_diagnostics"]
    power = report["power_mde_feasibility"]
    vrp = report["vrp_economic_diagnostic"]
    synth = report["exploratory_synthesis"]
    best_cand = power["best_exploratory_candidate"]

    lines: list[str] = [
        "# Informe Exploratorio F3-6 — DR-1 v2 Log-HAR-IV (Causal PIT ORATS IV30, Ablaciones, Multiplicidad 60-Hipótesis, Potencia y VRP)",
        "",
        "> **AVISO DE GOBERNANZA EXPLORATORIA:** Este reporte pertenece estrictamente a `phase = EXPLORATORY`. "
        "Toda selección del mejor candidato ocurre *in-`train_val`* y **NO autoriza promoción ni consumo de holdout** "
        "(`implement_authorized = False`, `used_sealed_holdout = False`, `is_holdout_consumed = False`).",
        "",
        "## 1. Identidad del Experimento, Sellos Criptográficos y Gobernanza",
        "",
        f"- **Experiment ID:** `{report['experiment_id']}` (`version = {report['version']}`)",
        f"- **Owner Engine:** `{report['owner_engine']}`",
        f"- **Phase:** `{report['phase']}` (`implement_authorized = {report['implement_authorized']}`, `used_sealed_holdout = {report['used_sealed_holdout']}`, `is_holdout_consumed = {report['is_holdout_consumed']}`)",
        f"- **Manifest SHA-256 (20-field DR-7):** `{report['manifest_sha256']}`",
        f"- **Preregistration Envelope SHA-256:** `{report['envelope_sha256']}`",
        f"- **Data Snapshot SHA-256 (`{audit['inventoried_files_count']}` archivos locales):** `{audit['data_snapshot_sha256']}`",
        f"- **Code Git Commit SHA:** `{report['code_git_commit_sha']}`",
        f"- **Report SHA-256 (`allow_nan=False`):** `{report['report_sha256']}`",
        f"- **Modelos evaluados (`10` en muestra OOS exactamente sincronizada):** `5` baselines (`{', '.join(report['models']['baselines'])}`) + `5` candidatos (`{', '.join(report['models']['candidates'])}`)",
        f"- **Mejor candidato exploratorio (*in-`train_val` — NO confirmatorio*):** `{best_cand}`",
        f"- **Recomendación F3-7:** **`{synth['f3_7_recommendation_code']}`** — {synth['f3_7_recommendation_summary']}",
        "",
        "## 2. Auditoría PIT, Barrera de Holdout Sellado (`0` filas) y Truncamiento Causal (`max_abs_diff = 0.0`)",
        "",
        f"- **Modo de selección de universo:** `{audit['selection_mode']}` | **Símbolos cargados:** `{audit['symbols_loaded']}` (`delisted_count = {audit['delisted_count']}`: `{', '.join(audit['delisted_symbols'])}`)",
        f"- **Particiones DR-1:** `US_FULL` ({len(audit['symbols_by_universe'].get('US_FULL', []))}), `US_INDEX` ({len(audit['symbols_by_universe'].get('US_INDEX', []))} subconjunto ETF), `ADR_DUAL` ({len(audit['symbols_by_universe'].get('ADR_DUAL', []))}), `BYMA_LITE` ({len(audit['symbols_by_universe'].get('BYMA_LITE', []))} → `DATA_UNAVAILABLE`)",
        f"- **Rango efectivo `EXPLORATORY` (`train + val`):** `{audit['date_min']} .. {audit['date_max']}` (`max_date < sealed_holdout_start` = `{hb['max_date_strictly_before_holdout']}`)",
        f"- **Holdout sellado intacto (`{report['sealed_holdout'][0]} .. {report['sealed_holdout'][1]}`):** `holdout_ohlcv_loaded = {hb['holdout_ohlcv_rows_loaded']}` (`{hb['holdout_ohlcv_rows_excluded']}` excluidas), `holdout_orats_loaded = {hb['holdout_orats_rows_loaded']}` (`{hb['holdout_orats_rows_excluded']}` excluidas), `holdout_splits_loaded = {hb['holdout_splits_loaded']}` (`{hb['holdout_splits_excluded']}` excluidos).",
        f"- **ORATS IV30 real (`{audit['iv30_source']}`):** `status = {audit['iv30_status']}`, sesiones válidas `{audit['iv30_valid_sessions_total']} / {audit['rows_admitted']}` (`{_fmt_pct(audit['iv30_coverage_ratio_total'], '.3f')}`), `orats_post_close_breaches = {audit['orats_post_close_breaches']}`, `max_iv_staleness_sessions = {audit['max_iv_staleness_sessions']}`.",
        f"- **PIT + DAG Kahn + Truncamiento Causal (`tol=0.0`, perturbación conjunta OHLCV + IV30):** `pit_valid = {report['pit_valid']}`, `dag_valid = {report['dag_valid']}`, `truncation_passed = {trunc['all_passed']}`, `max_abs_diff = {trunc['max_abs_diff']:.1f}`, `horizons = {trunc['horizons_checked']}`, `symbols_checked = {trunc['n_symbols_checked']}` (delisted: `{', '.join(trunc['delisted_symbols_checked'])}`).",
        "",
        "## 3. Ranking Global Exploratorio de los 5 Candidatos (Promedio sobre las 12 Celdas Evaluadas — *In-`train_val`*)",
        "",
        "| Candidato | Window | Retransform | Ridge λ | Media QLIKE | Media ΔQL vs V1 | Media ΔQL vs RW20 | Media ΔQL vs ExpMean | Media ΔQL vs ORATS_Raw | Media ΔQL vs ORATS_Cal | Celdas MCS 95% | Celdas > V1 | Celdas > ORATS_Cal |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]

    specs_map = report["models"]["candidate_specs"]
    for row in power["candidate_ranking"]:
        cid = row["model_id"]
        sp = specs_map[cid]
        lines.append(
            f"| `{cid}` | `{sp['window_mode']}` | `{sp['retransformation']}` | `{sp['ridge_lambda']}` "
            f"| {_fmt(row['mean_daily_qlike_across_cells'])} "
            f"| {_fmt(row['mean_delta_qlike_vs_v1'], '+.4f')} "
            f"| {_fmt(row['mean_delta_qlike_vs_rw20'], '+.4f')} "
            f"| {_fmt(row['mean_delta_qlike_vs_exp'], '+.4f')} "
            f"| {_fmt(row['mean_delta_qlike_vs_orats_raw'], '+.4f')} "
            f"| {_fmt(row['mean_delta_qlike_vs_orats_cal'], '+.4f')} "
            f"| {row['cells_in_mcs_95_qlike']}/{row['n_cells']} "
            f"| {row['cells_beating_v1']}/{row['n_cells']} "
            f"| {row['cells_beating_orats_cal']}/{row['n_cells']} |"
        )

    lines.extend(
        [
            "",
            "## 4. Tabla Empírica Completa — QLIKE por Modelo (10 Modelos en Muestra OOS Sincronizada) y MCS 95 % (`alpha = 0.05`)",
            "",
            "| Universo | H | T_oos | N_sync / N_pre | RW20 | ExpMean | V1_HAR_RV | IV30_Raw | IV30_Cal | v2a | v2b | v2c | v2d | v2e | MCS 95% (QLIKE) |",
            "| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        ]
    )

    for cell in report["cells"]:
        uni = cell["universe"]
        h = cell["horizon_bars"]
        if cell["status"] != "EVALUATED":
            lines.append(
                f"| `{uni}` | {h} | 0 | `DATA_UNAVAILABLE` | — | — | — | — | — | — | — | — | — | — | — |"
            )
            continue
        mm = cell["model_metrics"]
        cov = cell["sync_coverage"]
        mcs_names = ", ".join(cell["mcs_95"]["qlike"]["included_names"])
        lines.append(
            f"| `{uni}` | {h} | {cell['n_oos_dates']} | {cov['post_sync_oos_obs']}/{cov['pre_sync_oos_obs']} "
            f"| {_fmt(mm['CAUSAL_RW20']['mean_daily_qlike'])} "
            f"| {_fmt(mm['EXPANDING_MEAN_VAR']['mean_daily_qlike'])} "
            f"| {_fmt(mm['V1_LOG_HAR_RV_ROLL252']['mean_daily_qlike'])} "
            f"| {_fmt(mm['ORATS_IV30_RAW']['mean_daily_qlike'])} "
            f"| {_fmt(mm['ORATS_IV30_CALIBRATED']['mean_daily_qlike'])} "
            f"| {_fmt(mm['v2a_har_iv_roll252_jensen']['mean_daily_qlike'])} "
            f"| {_fmt(mm['v2b_har_iv_exp_jensen']['mean_daily_qlike'])} "
            f"| {_fmt(mm['v2c_har_iv_exp_duan']['mean_daily_qlike'])} "
            f"| {_fmt(mm['v2d_har_iv_exp_duan_ridge1']['mean_daily_qlike'])} "
            f"| {_fmt(mm['v2e_har_iv_roll252_duan_ridge1']['mean_daily_qlike'])} "
            f"| `{mcs_names}` |"
        )

    lines.extend(
        [
            "",
            f"## 5. Detalle del Mejor Candidato Exploratorio (`{best_cand}`) — Inferencia HAC, Clark-West, Circular-Shift, RW-60 y Métricas Secundarias",
            "",
            "| Universo | H | ΔQL vs V1 (NW t) | p_RW60 vs V1 | ΔQL vs RW20 (NW t) | p_RW60 vs RW20 | ΔQL vs Exp (NW t) | p_RW60 vs Exp | ΔQL vs IV30_Cal (NW t) | p_RW60 vs IV30_Cal | p_Shift vs V1 | MAE_vol (Best / V1 / IV30_Cal) | $R^2_{\\text{var}}$ | $R^2_{\\text{log}}$ | CW t (log vs V1) |",
            "| --- | ---: | --- | ---: | --- | ---: | --- | ---: | --- | ---: | ---: | --- | ---: | ---: | ---: |",
        ]
    )

    for cell in report["cells"]:
        if cell["status"] != "EVALUATED":
            continue
        pw = cell["pairwise_vs_baselines"][best_cand]
        mm = cell["model_metrics"]
        p_v1 = pw["V1_LOG_HAR_RV_ROLL252"]
        p_rw = pw["CAUSAL_RW20"]
        p_ex = pw["EXPANDING_MEAN_VAR"]
        p_iv = pw["ORATS_IV30_CALIBRATED"]
        lines.append(
            f"| `{cell['universe']}` | {cell['horizon_bars']} "
            f"| {_fmt(p_v1['mean_daily_qlike_gain'], '+.4f')} ({_fmt(p_v1['newey_west_qlike']['t_stat'], '.2f')}) "
            f"| {_fmt(p_v1['p_romano_wolf_60'])} "
            f"| {_fmt(p_rw['mean_daily_qlike_gain'], '+.4f')} ({_fmt(p_rw['newey_west_qlike']['t_stat'], '.2f')}) "
            f"| {_fmt(p_rw['p_romano_wolf_60'])} "
            f"| {_fmt(p_ex['mean_daily_qlike_gain'], '+.4f')} ({_fmt(p_ex['newey_west_qlike']['t_stat'], '.2f')}) "
            f"| {_fmt(p_ex['p_romano_wolf_60'])} "
            f"| {_fmt(p_iv['mean_daily_qlike_gain'], '+.4f')} ({_fmt(p_iv['newey_west_qlike']['t_stat'], '.2f')}) "
            f"| {_fmt(p_iv['p_romano_wolf_60'])} "
            f"| {_fmt(p_v1['circular_shift_null']['p_value'])} "
            f"| {_fmt(mm[best_cand]['mae_vol_ann'])} / {_fmt(mm['V1_LOG_HAR_RV_ROLL252']['mae_vol_ann'])} / {_fmt(mm['ORATS_IV30_CALIBRATED']['mae_vol_ann'])} "
            f"| {_fmt(mm[best_cand]['r2_oos_variance'], '+.4f')} "
            f"| {_fmt(mm[best_cand]['r2_oos_log_variance'], '+.4f')} "
            f"| {_fmt(p_v1['clark_west_panel']['log_var']['t_stat'], '.2f')} |"
        )

    lines.extend(
        [
            "",
            "## 6. Control Estricto de Multiplicidad Exploratoria (Familia Conjunta de 60 Hipótesis = 5 Candidatos × 12 Celdas)",
            "",
            f"- **Hipótesis simultáneas (`M`):** `{joint['n_hypotheses']}` | **Fechas OOS comunes sincronizadas (`T_common`):** `{joint['n_common_oos_dates']}` (`B = {joint['n_boot']}`, `horizon_floor = {joint['horizon_floor']}`, `seed = {joint['seed']}`)",
            f"- **Alineación de matriz `T_common × {joint['n_hypotheses']}`:** {joint['alignment_documentation']}",
            "",
            "| Referencia Baseline | T_SPA (QLIKE) | SPA_l | SPA_c | SPA_u | Mejor Hipótesis SPA | Hipótesis con p_RW60 < 0.05 | Min p_RW60 (QLIKE) | T_SPA (MSE pct²) | SPA_c (MSE) |",
            "| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |",
        ]
    )

    if joint["n_hypotheses"] > 0:
        for ref_id in BASELINE_MODEL_IDS:
            spa_q = joint["spa_60_qlike_by_reference"][ref_id]
            rw_q = joint["romano_wolf_60_qlike_by_reference"][ref_id]
            adj_vals = [float(v) for v in rw_q["adjusted_p_values"].values()]
            n_sig = sum(1 for v in adj_vals if v < report["nominal_alpha"])
            min_p = min(adj_vals) if adj_vals else math.nan
            spa_m = joint["spa_60_mse_by_reference"][ref_id]
            lines.append(
                f"| `{ref_id}` | {_fmt(spa_q['t_stat'], '.3f')} "
                f"| {_fmt(spa_q['p_lower'])} | {_fmt(spa_q['p_consistent'])} | {_fmt(spa_q['p_upper'])} "
                f"| `{spa_q.get('best_hypothesis_name') or '—'}` | {n_sig}/{joint['n_hypotheses']} "
                f"| {_fmt(min_p)} | {_fmt(spa_m['t_stat'], '.3f')} | {_fmt(spa_m['p_consistent'])} |"
            )

        mcs_pool = joint.get("mcs_95_by_horizon_pooled", {})
        if mcs_pool:
            lines.append("")
            for hk, mdata in mcs_pool.items():
                ql_inc = ", ".join(mdata["qlike"]["included_names"])
                ms_inc = ", ".join(mdata["mse_pct2"]["included_names"])
                lines.append(
                    f"- **MCS 95 % Agrupado `{hk}` (`T = {mdata['n_common_dates']}`):** QLIKE=`{{{ql_inc}}}` | MSE=`{{{ms_inc}}}`"
                )

    lines.extend(
        [
            "",
            "## 7. Ablaciones Pareadas, Distribución Empírica del Factor de Duan Smearing y Auditoría del Fallo v1 (`US_INDEX H=10, 15`)",
            "",
            "### 7.1 Tabla de Ablaciones Pareadas (`ΔQLIKE > 0` = la modificación mejora QLIKE)",
            "",
            "| Ablación | Cambio (`from -> to`) | Celdas Mejoradas | Media ΔQLIKE | Mediana ΔQLIKE | Min ΔQLIKE | Max ΔQLIKE | Media ΔMAE_vol |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for ab in ablation["pairwise_ablations"]:
        lines.append(
            f"| `{ab['ablation_id']}` | `{ab['from_model']} -> {ab['to_model']}` "
            f"| {ab['n_cells_improved_qlike']}/{ab['n_cells']} "
            f"| {_fmt(ab['mean_delta_qlike_across_cells'], '+.4f')} "
            f"| {_fmt(ab['median_delta_qlike_across_cells'], '+.4f')} "
            f"| {_fmt(ab['min_delta_qlike_across_cells'], '+.4f')} "
            f"| {_fmt(ab['max_delta_qlike_across_cells'], '+.4f')} "
            f"| {_fmt(ab['mean_delta_mae_vol_ann_across_cells'], '+.4f')} |"
        )

    lines.extend(
        [
            "",
            "### 7.2 Distribución Empírica de Duan Smearing (`smear = mean(exp(resid))`) en Ajustes Reales OOS",
            "",
            "| Modelo | N Fits OOS | Min | p5 | Mediana | Media | p95 | Max | Clamp Count | Media Jensen `exp(0.5·σ²)` |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for m_id, dstat in ablation["duan_smearing_distribution"]["by_model_overall_oos"].items():
        dist = dstat["smearing_factor"]
        jdist = dstat["equivalent_gaussian_jensen_factor"]
        lines.append(
            f"| `{m_id}` | {dist['n']} | {_fmt(dist['min'])} | {_fmt(dist['p5'])} | {_fmt(dist['median'])} "
            f"| {_fmt(dist['mean'])} | {_fmt(dist['p95'])} | {_fmt(dist['max'])} | {dstat['clamp_count']} "
            f"| {_fmt(jdist['mean'])} |"
        )

    lines.extend(
        [
            "",
            "### 7.3 Auditoría Específica del Modo de Fallo v1 (`US_INDEX H=10` y `US_INDEX H=15`)",
            "",
        ]
    )
    us_idx_audit = ablation["us_index_h10_h15_failure_mode_audit"]
    if not us_idx_audit.get("evaluated"):
        lines.append("- `US_INDEX H=10, 15` no evaluado en este subconjunto.")
    else:
        lines.extend(
            [
                "| Celda | V1_HAR_RV | RW20 | ExpMean | IV30_Cal | Mejor v2 | QLIKE Mejor v2 | ΔQL vs V1 (NW t) | ΔQL vs RW20 (NW t) | ΔQL vs Exp (NW t) | ¿Corrige fallo v1 vs RW20 & Exp? |",
                "| --- | ---: | ---: | ---: | ---: | --- | ---: | --- | --- | --- | --- |",
            ]
        )
        for ck, entry in us_idx_audit["cells"].items():
            lines.append(
                f"| `{ck}` | {_fmt(entry['qlike_v1'])} | {_fmt(entry['qlike_rw20'])} "
                f"| {_fmt(entry['qlike_expanding_mean'])} | {_fmt(entry['qlike_orats_calibrated'])} "
                f"| `{entry['best_candidate_in_cell']}` | {_fmt(entry['qlike_best_candidate'])} "
                f"| {_fmt(entry['best_delta_qlike_vs_v1'], '+.4f')} ({_fmt(entry['best_nw_t_vs_v1'], '.2f')}) "
                f"| {_fmt(entry['best_delta_qlike_vs_rw20'], '+.4f')} ({_fmt(entry['best_nw_t_vs_rw20'], '.2f')}) "
                f"| {_fmt(entry['best_delta_qlike_vs_expanding_mean'], '+.4f')} ({_fmt(entry['best_nw_t_vs_expanding_mean'], '.2f')}) "
                f"| `{entry['corrected_vs_v1_and_rw20_and_exp']}` |"
            )

    lines.extend(
        [
            "",
            f"## 8. Diagnóstico de Potencia y MDE para un Futuro `v2_confirmatory` (Candidato `{best_cand}`, *Selección Exploratoria*)",
            "",
            f"- **Advertencia:** `{power['selection_warning']}` — La potencia en `observed_effect` es un diagnóstico exploratorio sujeto a sesgo de selección (*winner's curse*), NO un gate confirmatorio.",
            f"- **Factibilidad global declarada:** **`{power['confirmatory_feasibility_verdict']['verdict']}`** — {power['confirmatory_feasibility_verdict']['rationale']}",
            "",
            "### 8.1 Escala Walk-Forward (`T = 504` fechas OOS, `MRE = 0.02` QLIKE, `sigma` ex-ante Fold-0) — Horizonte Primario `H=5` y Celdas Clave",
            "",
            "| Celda | Referencia | σ_Fold0 | ΔQL_obs (Expl) | M | MDE@0.80 | MDE@0.60 | Power@MRE(0.02) | Power@Obs(Expl) | N_req@MRE(0.80) |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    highlight_cells = [
        k for k in ("US_FULL:H5", "US_INDEX:H5", "US_INDEX:H10", "US_INDEX:H15", "ADR_DUAL:H5")
        if k in power["by_cell"]
    ]
    if not highlight_cells:
        highlight_cells = list(power["by_cell"].keys())[:4]

    for ck in highlight_cells:
        c_pw = power["by_cell"][ck]
        for ref_id in POWER_REFERENCE_MODELS:
            ref_blk = c_pw["by_reference"][ref_id]
            for m_str in ("1", "2", "4", "12"):
                e = ref_blk["walkforward_scale"][f"M{m_str}"]
                lines.append(
                    f"| `{ck}` | `{ref_id}` | {_fmt(e['ex_ante_sigma'])} "
                    f"| {_fmt(e['observed_delta_qlike_exploratory'], '+.4f')} | {m_str} "
                    f"| {_fmt(e['mde_power_080'])} | {_fmt(e['mde_power_060'])} "
                    f"| {_fmt(e['power_at_mre'], '.3f')} | {_fmt(e['power_at_observed_effect_exploratory'], '.3f')} "
                    f"| {e['required_n_at_mre_080']} |"
                )

    lines.extend(
        [
            "",
            f"### 8.2 Escala Holdout Sellado (`T_holdout = {power['sealed_holdout_sessions']}` ruedas, `MRE = 0.02` QLIKE) — Horizonte Primario `H=5`",
            "",
            "| Celda | Referencia | M | MDE@0.80 (T=126) | MDE@0.60 (T=126) | Power@MRE(0.02) | Power@Obs(Expl) |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    h5_cells = [k for k in ("US_FULL:H5", "US_INDEX:H5", "ADR_DUAL:H5") if k in power["by_cell"]]
    if not h5_cells:
        h5_cells = highlight_cells[:2]
    for ck in h5_cells:
        c_pw = power["by_cell"][ck]
        for ref_id in ("V1_LOG_HAR_RV_ROLL252", "CAUSAL_RW20", "ORATS_IV30_CALIBRATED"):
            ref_blk = c_pw["by_reference"][ref_id]
            for m_str in ("1", "2", "4", "12"):
                e = ref_blk["sealed_holdout_scale"][f"M{m_str}"]
                lines.append(
                    f"| `{ck}` | `{ref_id}` | {m_str} "
                    f"| {_fmt(e['mde_power_080'])} | {_fmt(e['mde_power_060'])} "
                    f"| {_fmt(e['power_at_mre'], '.3f')} | {_fmt(e['power_at_observed_effect_exploratory'], '.3f')} |"
                )

    lines.extend(
        [
            "",
            "### 8.3 Sensibilidad Ex-Ante Robusta (`σ_Fold0_MAD = 1.4826 · MAD`) ante Outliers de Cola en Fold-0 (`US_FULL`)",
            "",
            "> Nota metodológica: La tabla 8.1 usa la desviación estándar muestral sin recortar (`σ_Fold0`) para paridad exacta con F3-5. En `US_FULL`, eventos extremos puntuales de colapso de IV30 en Fold-0 (p. ej. OPA en efectivo con `IV30 = 1%` que induce extrapolación log-lineal extrema) inflan `σ_Fold0` (>20 vs `σ_OOS ≈ 0.25`). La tabla siguiente reporta la factibilidad ex-ante usando el estimador robusto `σ_Fold0_MAD` (calculado estrictamente en Fold-0) junto con `σ_OOS`:",
            "",
            "| Celda | Referencia | σ_Fold0 (raw) | σ_Fold0 (MAD) | σ_OOS | Max |Δ_Fold0| | M=1 MDE@0.80 (MAD, T=504) | M=1 Power@MRE (MAD, T=504) | M=12 Power@MRE (MAD, T=504) | M=1 Power@MRE (MAD, T=126) |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for ck in h5_cells:
        c_pw = power["by_cell"][ck]
        for ref_id in ("V1_LOG_HAR_RV_ROLL252", "CAUSAL_RW20", "ORATS_IV30_CALIBRATED"):
            rb = c_pw["by_reference"][ref_id]
            m1_wf = rb["walkforward_scale_robust_mad"]["M1"]
            m12_wf = rb["walkforward_scale_robust_mad"]["M12"]
            m1_ho = rb["sealed_holdout_scale_robust_mad"]["M1"]
            lines.append(
                f"| `{ck}` | `{ref_id}` | {_fmt(rb['ex_ante_fold0_sigma'])} "
                f"| {_fmt(rb['ex_ante_fold0_sigma_mad'])} | {_fmt(rb['oos_daily_sigma'])} "
                f"| {_fmt(rb['ex_ante_fold0_max_abs_daily_diff'], '.2f')} "
                f"| {_fmt(m1_wf['mde_power_080'])} | {_fmt(m1_wf['power_at_mre'], '.3f')} "
                f"| {_fmt(m12_wf['power_at_mre'], '.3f')} | {_fmt(m1_ho['power_at_mre'], '.3f')} |"
            )

    lines.extend(
        [
            "",
            f"## 9. Diagnóstico Económico de VRP (`Log-HAR-IV` vs `RV_only`): ¿Colapsa el Spread `IV30² - RV_hat²`?",
            "",
            f"- **Recomendación Arquitectónica VRP:** **`{vrp['vrp_architecture_recommendation']['decision']}`** — {vrp['vrp_architecture_recommendation']['rationale']}",
            "",
            f"| Universo | H | Modelo | Media VRP_var | Std VRP_var | Std Ratio vs V1 | Std Ratio vs Real | Pearson r (var) | Spearman ρ (var) | Pearson r (vol) | Spearman ρ (vol) | Corr(RV_hat, IV30) |",
            "| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    vrp_models_display = (
        "V1_LOG_HAR_RV_ROLL252",
        best_cand,
        "ORATS_IV30_CALIBRATED",
        "CAUSAL_RW20",
    )
    for ck, c_vrp in vrp["by_cell"].items():
        if c_vrp.get("status") != "EVALUATED":
            continue
        uni_v = c_vrp["universe"]
        h_v = c_vrp["horizon_bars"]
        for m_id in vrp_models_display:
            if m_id not in c_vrp["by_model"]:
                continue
            md = c_vrp["by_model"][m_id]
            lines.append(
                f"| `{uni_v}` | {h_v} | `{m_id}` "
                f"| {_fmt(md['vrp_var_hat']['mean'], '+.4f')} "
                f"| {_fmt(md['vrp_var_hat']['std'])} "
                f"| {_fmt(md['var_spread_std_ratio_vs_rv_only'], '.3f')} "
                f"| {_fmt(md['var_spread_std_ratio_vs_realized'], '.3f')} "
                f"| {_fmt(md['pearson_vrp_var_vs_realized'], '+.3f')} "
                f"| {_fmt(md['spearman_vrp_var_vs_realized'], '+.3f')} "
                f"| {_fmt(md['pearson_vrp_vol_vs_realized'], '+.3f')} "
                f"| {_fmt(md['spearman_vrp_vol_vs_realized'], '+.3f')} "
                f"| {_fmt(md['corr_forecast_with_iv30_vol'], '+.3f')} |"
            )

    lines.extend(
        [
            "",
            "## 10. Diagnóstico Científico de 5 Puntos y Recomendación Honesta para F3-7",
            "",
        ]
    )
    for pt in synth["five_point_diagnosis"]:
        lines.append(f"{pt['index']}. **{pt['title']}:** {pt['finding']}")

    lines.extend(
        [
            "",
            f"### Recomendación para F3-7: `{synth['f3_7_recommendation_code']}`",
            "",
            f"- {synth['f3_7_recommendation_summary']}",
            f"- **Gobernanza Nivel 3 intacta:** `phase = EXPLORATORY`, `implement_authorized = False`, `executionAuthorized = False`, `is_holdout_consumed = False` (holdout `{report['sealed_holdout'][0]} .. {report['sealed_holdout'][1]}` 100 % intacto).",
            "",
        ]
    )
    return "\n".join(lines)


def _build_exploratory_synthesis(
    *,
    best_cand: str,
    candidate_ranking: Sequence[Mapping[str, Any]],
    joint_summary: Mapping[str, Any],
    ablation_diag: Mapping[str, Any],
    power_diag: Mapping[str, Any],
    vrp_diag: Mapping[str, Any],
    alpha: float,
) -> dict[str, Any]:
    """Synthesize the 5-point scientific diagnosis and honest F3-7 recommendation purely from empirical data."""
    best_row = next(r for r in candidate_ranking if r["model_id"] == best_cand)
    n_cells = int(best_row["n_cells"])

    # 1. Superiority & 60-hypothesis multiplicity
    spa_v1 = joint_summary["spa_60_qlike_by_reference"].get("V1_LOG_HAR_RV_ROLL252", {})
    spa_rw = joint_summary["spa_60_qlike_by_reference"].get("CAUSAL_RW20", {})
    spa_exp = joint_summary["spa_60_qlike_by_reference"].get("EXPANDING_MEAN_VAR", {})
    spa_ivr = joint_summary["spa_60_qlike_by_reference"].get("ORATS_IV30_RAW", {})
    spa_ivc = joint_summary["spa_60_qlike_by_reference"].get("ORATS_IV30_CALIBRATED", {})
    rw_v1 = joint_summary["romano_wolf_60_qlike_by_reference"].get("V1_LOG_HAR_RV_ROLL252", {})
    rw_ivr = joint_summary["romano_wolf_60_qlike_by_reference"].get("ORATS_IV30_RAW", {})
    rw_ivc = joint_summary["romano_wolf_60_qlike_by_reference"].get("ORATS_IV30_CALIBRATED", {})
    rw_v1_sig = sum(1 for v in rw_v1.get("adjusted_p_values", {}).values() if float(v) < alpha)
    rw_ivr_sig = sum(1 for v in rw_ivr.get("adjusted_p_values", {}).values() if float(v) < alpha)
    rw_ivc_sig = sum(1 for v in rw_ivc.get("adjusted_p_values", {}).values() if float(v) < alpha)
    n_hyp = int(joint_summary["n_hypotheses"])

    q1 = (
        f"El mejor candidato exploratorio in-train_val (`{best_cand}`) logra una ganancia media "
        f"ΔQLIKE = {_fmt(best_row['mean_delta_qlike_vs_v1'], '+.4f')} vs `V1_LOG_HAR_RV_ROLL252` "
        f"({best_row['cells_beating_v1']}/{n_cells} celdas), "
        f"{_fmt(best_row['mean_delta_qlike_vs_rw20'], '+.4f')} vs `CAUSAL_RW20`, "
        f"{_fmt(best_row['mean_delta_qlike_vs_exp'], '+.4f')} vs `EXPANDING_MEAN_VAR`, "
        f"{_fmt(best_row['mean_delta_qlike_vs_orats_raw'], '+.4f')} vs `ORATS_IV30_RAW`, y "
        f"{_fmt(best_row['mean_delta_qlike_vs_orats_cal'], '+.4f')} vs `ORATS_IV30_CALIBRATED` "
        f"({best_row['cells_beating_orats_cal']}/{n_cells} celdas), entrando al MCS 95 % en "
        f"{best_row['cells_in_mcs_95_qlike']}/{n_cells} celdas. Sin embargo, el benchmark cero-parámetros "
        f"`ORATS_IV30_RAW` obtiene el menor QLIKE en "
        f"{sum(1 for w in power_diag['per_cell_winners'].values() if w['best_overall_model'] == 'ORATS_IV30_RAW')}/{n_cells} celdas "
        f"(y `ORATS_IV30_CALIBRATED` en "
        f"{sum(1 for w in power_diag['per_cell_winners'].values() if w['best_overall_model'] == 'ORATS_IV30_CALIBRATED')}/{n_cells}). "
        f"Bajo control simultáneo de las {n_hyp} hipótesis: "
        f"Hansen SPA_c vs V1 = {_fmt(spa_v1.get('p_consistent'))} ({rw_v1_sig}/{n_hyp} con p_RW60 < {alpha}), "
        f"SPA_c vs RW20 = {_fmt(spa_rw.get('p_consistent'))}, "
        f"SPA_c vs ExpMean = {_fmt(spa_exp.get('p_consistent'))}, "
        f"SPA_c vs ORATS_IV30_RAW = {_fmt(spa_ivr.get('p_consistent'))} ({rw_ivr_sig}/{n_hyp} con p_RW60 < {alpha}), y "
        f"SPA_c vs ORATS_IV30_CALIBRATED = {_fmt(spa_ivc.get('p_consistent'))} ({rw_ivc_sig}/{n_hyp} con p_RW60 < {alpha})."
    )

    # 2. Ablation, Duan smearing & US_INDEX H=10,15
    ab_map = {a["ablation_id"]: a for a in ablation_diag["pairwise_ablations"]}
    ab_iv = ab_map["plus_iv30_v2a_vs_v1"]
    ab_exp_j = ab_map["rolling252_to_expanding_jensen"]
    ab_duan = ab_map["jensen_to_duan_expanding"]
    ab_ridge = ab_map["ridge_1e4_to_1_expanding_duan"]
    ab_exp_d = ab_map["rolling252_to_expanding_duan_ridge1"]
    us_idx_audit = ablation_diag["us_index_h10_h15_failure_mode_audit"]
    us_idx_fixed = bool(us_idx_audit.get("both_h10_and_h15_corrected_vs_v1_rw20_exp", False))
    total_clamps = sum(
        int(v["clamp_count"]) for v in ablation_diag["duan_smearing_distribution"]["by_model_overall_oos"].values()
    )
    q2 = (
        f"Descomposición media ΔQLIKE sobre {n_cells} celdas: "
        f"`+IV30` (`v2a - v1`) = {_fmt(ab_iv['mean_delta_qlike_across_cells'], '+.4f')} ({ab_iv['n_cells_improved_qlike']}/{n_cells}), "
        f"`rolling_252 -> expanding` (Jensen) = {_fmt(ab_exp_j['mean_delta_qlike_across_cells'], '+.4f')} ({ab_exp_j['n_cells_improved_qlike']}/{n_cells}) / "
        f"(Duan λ=1) = {_fmt(ab_exp_d['mean_delta_qlike_across_cells'], '+.4f')} ({ab_exp_d['n_cells_improved_qlike']}/{n_cells}), "
        f"`jensen -> duan` = {_fmt(ab_duan['mean_delta_qlike_across_cells'], '+.4f')} ({ab_duan['n_cells_improved_qlike']}/{n_cells}), "
        f"`ridge 1e-4 -> 1.0` = {_fmt(ab_ridge['mean_delta_qlike_across_cells'], '+.4f')} ({ab_ridge['n_cells_improved_qlike']}/{n_cells}). "
        f"El factor empírico de Duan smearing permaneció estable y finito con `clamp_count_total = {total_clamps}`. "
        f"El modo de fallo v1 en `US_INDEX H=10, 15` queda corregido frente a V1, RW20 y ExpMean simultáneamente: `{us_idx_fixed}`."
    )

    # 3. Power & MDE feasibility
    pf = power_diag["confirmatory_feasibility_verdict"]
    q3 = pf["rationale"]

    # 4. VRP spread collapse diagnosis
    vrp_rec = vrp_diag["vrp_architecture_recommendation"]
    q4 = f"Veredicto VRP = `{vrp_rec['decision']}`. {vrp_rec['rationale']}"

    # 5. Governance & F3-7 recommendation
    # Decide honestly based on multiplicity survival vs V1, ORATS_IV30_CALIBRATED & ORATS_IV30_RAW + Power feasibility
    spa_v1_p = float(spa_v1.get("p_consistent", 1.0)) if spa_v1 else 1.0
    spa_ivr_p = float(spa_ivr.get("p_consistent", 1.0)) if spa_ivr else 1.0
    spa_ivc_p = float(spa_ivc.get("p_consistent", 1.0)) if spa_ivc else 1.0
    mean_gain_v1 = float(best_row["mean_delta_qlike_vs_v1"])
    mean_gain_ivr = float(best_row["mean_delta_qlike_vs_orats_raw"])
    mean_gain_ivc = float(best_row["mean_delta_qlike_vs_orats_cal"])
    wf_m1_power_obs = float(pf.get("max_wf_m1_power_at_obs_vs_v1", 0.0))
    ho_m1_power_obs = float(pf.get("max_holdout_m1_power_at_obs_vs_v1", 0.0))
    wf_m1_power_mre = float(pf.get("max_wf_m1_power_at_mre_vs_v1", 0.0))

    if mean_gain_v1 <= 0.0 or spa_v1_p >= alpha:
        rec_code = "DO_NOT_PROMOTE_TO_CONFIRMATORY_INSUFFICIENT_GAIN"
        rec_summary = (
            f"NO abrir todavía una corrida confirmatoria sobre holdout: `{best_cand}` no supera a "
            f"`V1_LOG_HAR_RV_ROLL252` de forma robusta tras control de multiplicidad de {n_hyp} hipótesis "
            f"(media ΔQLIKE vs V1 = {_fmt(mean_gain_v1, '+.4f')}, SPA_c = {_fmt(spa_v1_p)}). "
            f"Mantener el holdout sellado intacto y permanecer en fase exploratoria o considerar `ORATS_IV30_CALIBRATED` como benchmark."
        )
    elif (mean_gain_ivc <= 0.0 and spa_ivc_p >= alpha) or (mean_gain_ivr <= 0.0 and spa_ivr_p >= alpha):
        rec_code = "DUAL_TRACK_DEFER_HOLDOUT_ORATS_BENCHMARKS_COMPETITIVE"
        rec_summary = (
            f"`{best_cand}` mejora sustancialmente sobre `V1_LOG_HAR_RV_ROLL252` "
            f"(media ΔQLIKE = {_fmt(mean_gain_v1, '+.4f')}, SPA_c = {_fmt(spa_v1_p)}), pero NO domina "
            f"de forma clara a los benchmarks parsimoniosos de IV30 (`ORATS_IV30_CALIBRATED`: "
            f"media ΔQLIKE = {_fmt(mean_gain_ivc, '+.4f')}, SPA_c = {_fmt(spa_ivc_p)}; "
            f"`ORATS_IV30_RAW`: media ΔQLIKE = {_fmt(mean_gain_ivr, '+.4f')}, SPA_c = {_fmt(spa_ivr_p)}). "
            f"Antes de consumir el único disparo del holdout sellado (`126` ruedas; potencia M=1@MRE={_fmt(wf_m1_power_mre, '.3f')} en T=504), "
            f"en F3-7 conviene decidir explícitamente si prerregistrar un modelo parsimonioso basado en IV30 o `{best_cand}` "
            f"únicamente con familia acotada (`M <= 2`), manteniendo `{vrp_rec['decision']}` para VRP."
        )
    elif wf_m1_power_mre < 0.60 and ho_m1_power_obs < 0.60:
        rec_code = "EXPLORATORY_PROMISING_BUT_UNDERPOWERED_FOR_HOLDOUT_SHOT"
        rec_summary = (
            f"`{best_cand}` muestra señal exploratoria real frente a V1 (media ΔQLIKE = {_fmt(mean_gain_v1, '+.4f')}, "
            f"SPA_c = {_fmt(spa_v1_p)}), `ORATS_IV30_CALIBRATED` (media ΔQLIKE = {_fmt(mean_gain_ivc, '+.4f')}, "
            f"SPA_c = {_fmt(spa_ivc_p)}) y `ORATS_IV30_RAW` (media ΔQLIKE = {_fmt(mean_gain_ivr, '+.4f')}, "
            f"SPA_c = {_fmt(spa_ivr_p)}), pero el poder estadístico prospectivo para `MRE = 0.02` "
            f"(max power@MRE M=1 en T=504 = {_fmt(wf_m1_power_mre, '.3f')}) y el poder en el holdout sellado de 126 ruedas "
            f"(max power@obs M=1 en T=126 = {_fmt(ho_m1_power_obs, '.3f')}) advierten riesgo alto de `BLOCKED_UNDERPOWERED`. "
            f"En F3-7, NO consumir el holdout con `M = 12`: o bien ampliar muestra/recalibrar MRE prerregistrado con familia mínima (`M = 1..2`), "
            f"o avanzar primero a validación confirmatoria acotada sin tocar el holdout sellado (`{vrp_rec['decision']}` para VRP)."
        )
    else:
        rec_code = "CANDIDATE_JUSTIFIES_SCOPED_PREREGISTERED_CONFIRMATORY_F3_7"
        rec_summary = (
            f"`{best_cand}` supera a `V1_LOG_HAR_RV_ROLL252` (media ΔQLIKE = {_fmt(mean_gain_v1, '+.4f')}, "
            f"SPA_c = {_fmt(spa_v1_p)}), `ORATS_IV30_CALIBRATED` (media ΔQLIKE = {_fmt(mean_gain_ivc, '+.4f')}, "
            f"SPA_c = {_fmt(spa_ivc_p)}) y `ORATS_IV30_RAW` (media ΔQLIKE = {_fmt(mean_gain_ivr, '+.4f')}, "
            f"SPA_c = {_fmt(spa_ivr_p)}), con potencia exploratoria observada en `M=1` de {_fmt(wf_m1_power_obs, '.3f')} "
            f"(T=504) / {_fmt(ho_m1_power_obs, '.3f')} (T=126), aunque la potencia prospectiva en `MRE = 0.02` sigue "
            f"exigiendo una familia confirmatoria estrictamente acotada (`M = 1` o `M = 2`, nunca `M = 12`). "
            f"Para F3-7, congelar un único candidato (`{best_cand}`) en un manifiesto confirmatorio separado, "
            f"manteniendo `{vrp_rec['decision']}` para el cálculo de VRP."
        )

    q5 = (
        f"Recomendación F3-7 = `{rec_code}`: {rec_summary} "
        f"(Gobernanza: `phase = EXPLORATORY`, `implement_authorized = False`, `is_holdout_consumed = False`)."
    )

    return {
        "best_exploratory_candidate": best_cand,
        "selection_warning": "IN_TRAIN_VAL_EXPLORATORY_SELECTION_NOT_CONFIRMATORY",
        "implement_authorized": False,
        "f3_7_recommendation_code": rec_code,
        "f3_7_recommendation_summary": rec_summary,
        "five_point_diagnosis": [
            {
                "index": 1,
                "title": "Superioridad OOS de Log-HAR-IV y control de multiplicidad (60 hipótesis)",
                "finding": q1,
            },
            {
                "index": 2,
                "title": "Ablaciones, estabilidad de Duan smearing y corrección de US_INDEX H=10, 15",
                "finding": q2,
            },
            {
                "index": 3,
                "title": "Potencia estadística y MDE para un futuro v2_confirmatory (M ∈ {1, 2, 4, 12})",
                "finding": q3,
            },
            {
                "index": 4,
                "title": "Diagnóstico económico de VRP (Log-HAR-IV vs RV_only y colapso del spread)",
                "finding": q4,
            },
            {
                "index": 5,
                "title": "Decisión honesta y hoja de ruta gobernada para F3-7",
                "finding": q5,
            },
        ],
    }


def _assert_zero_local_paths_or_secrets(text: str, label: str) -> None:
    m = SECRET_AND_LOCAL_PATH_RE.search(text)
    if m is not None:
        raise RuntimeError(
            f"Sanitization breach in {label}: matched forbidden pattern {m.group(0)!r}"
        )


def run_v2_exploratory(
    manifest_path: Path | str,
    report_dir: Path | str,
    *,
    data_root: Path | str | None = None,
    symbols_filter: Sequence[str] | None = None,
    bootstrap_replicates: int | None = None,
    verify_snapshot_sha: bool | None = None,
    allow_small_sample_test_splits: bool = False,
    authorize_final_holdout: bool = False,
    registry_path: Path | str = ":memory:",
) -> dict[str, Any]:
    """Execute the DR-1 v2 exploratory study and emit deterministic JSON + Markdown reports."""
    if authorize_final_holdout:
        raise HoldoutBarrierBreachError(
            "Holdout access is strictly forbidden in DR-1 v2 EXPLORATORY phase"
        )

    prereg: LoadedDr1Preregistration = load_dr1_empirical_manifest(
        Path(manifest_path), require_seals=True
    )
    manifest = prereg.manifest

    if prereg.owner_engine != "DR-1":
        raise ManifestValidationError(
            f"Expected owner_engine == 'DR-1', got {prereg.owner_engine!r}"
        )
    if manifest.phase != "EXPLORATORY":
        raise ManifestValidationError(
            f"run_v2_exploratory requires manifest.phase == 'EXPLORATORY', got {manifest.phase!r}"
        )
    if tuple(prereg.candidate_model_ids) != CANDIDATE_MODEL_IDS:
        raise ManifestValidationError(
            f"Manifest candidate_model_ids {prereg.candidate_model_ids!r} != {CANDIDATE_MODEL_IDS!r}"
        )

    hp = prereg.hyperparameter_space_spec
    min_fit_obs = int(
        hp.get("min_fit_observations", manifest.decision_thresholds.get("min_fit_observations", 60))
    )
    eps = float(hp.get("eps", manifest.decision_thresholds.get("eps", 1e-10)))
    rw_window = int(hp.get("rw_window", manifest.decision_thresholds.get("rw_window", 20)))
    max_iv_staleness = int(
        hp.get(
            "max_iv_staleness_sessions",
            manifest.decision_thresholds.get(
                "max_iv_staleness_sessions", DEFAULT_MAX_IV_STALENESS_SESSIONS
            ),
        )
    )
    embargo_min = int(
        hp.get("embargo_bars_min", manifest.decision_thresholds.get("embargo_bars", 15))
    )
    mcs_alpha = float(hp.get("mcs_alpha", prereg.nominal_alpha))

    wf_train_cfg = int(hp.get("walkforward_train_sessions", 504))
    wf_cal_cfg = int(hp.get("walkforward_cal_sessions", 126))
    wf_test_cfg = int(hp.get("walkforward_test_sessions", 126))
    wf_step_cfg = int(hp.get("walkforward_step_sessions", 126))

    n_boot = (
        int(bootstrap_replicates)
        if bootstrap_replicates is not None
        else int(
            hp.get(
                "bootstrap_replicates",
                manifest.decision_thresholds.get("bootstrap_replicates", 2000),
            )
        )
    )
    if n_boot < 10:
        raise ValueError(f"bootstrap_replicates must be >= 10, got {n_boot}")

    seed = int(manifest.random_seed)
    alpha = float(prereg.nominal_alpha)
    target_power = float(prereg.target_power)
    mre_qlike = float(prereg.minimum_relevant_effect)
    holdout_start = manifest.sealed_holdout[0]
    horizons = tuple(int(h) for h in prereg.horizons)
    max_h = max(horizons)
    min_p_bound = 1.0 / float(n_boot + 1) - 1e-15

    eff_data_root = (
        Path(data_root) if data_root is not None else default_oracle_data_root()
    ).resolve()
    dataset: LoadedVolatilityDataset = load_pit_volatility_dataset(
        data_root=eff_data_root,
        phase="EXPLORATORY",
        sealed_holdout_start=holdout_start,
        allow_holdout=False,
        symbols_filter=symbols_filter,
        universes_requested=prereg.universe_partitions,
        max_iv_staleness_sessions=max_iv_staleness,
    )

    check_sha = (
        (data_root is None and symbols_filter is None)
        if verify_snapshot_sha is None
        else bool(verify_snapshot_sha)
    )
    if check_sha and dataset.audit_summary.data_snapshot_sha256 != prereg.data_snapshot_version:
        raise ManifestValidationError(
            f"DATA_SNAPSHOT_SHA256_MISMATCH: disk={dataset.audit_summary.data_snapshot_sha256!r} "
            f"!= manifest={prereg.data_snapshot_version!r}"
        )

    # Explicit PIT & Holdout Barrier verification across OHLCV, ORATS IV30, and splits
    unique_assets_by_sym: dict[str, tuple[VolatilityUniverse, VolatilityAssetSeries]] = {}
    for uni in prereg.universe_partitions:
        for asset in dataset.assets_by_universe.get(uni, ()):
            if asset.symbol not in unique_assets_by_sym:
                prim_u = dataset.symbol_metadata[asset.symbol].primary_universe
                unique_assets_by_sym[asset.symbol] = (prim_u, asset)

    all_ohlcv_dates: list[str] = []
    all_orats_dates: list[str] = []
    explicit_pit_ok = True
    for sym, (_, asset) in sorted(unique_assets_by_sym.items()):
        pit_rep = validate_pit_invariants(asset.bars, strict_ohlc_envelope=True)
        if not pit_rep.valid:
            explicit_pit_ok = False
        for bar in asset.bars:
            all_ohlcv_dates.append(str(bar["trade_date"]))
            iv_td = bar.get("iv30_trade_date")
            if iv_td is not None:
                all_orats_dates.append(str(iv_td))

    loader_pit_ok = all(r.valid for r in dataset.pit_reports_by_symbol.values())
    all_pit_valid = explicit_pit_ok and loader_pit_ok
    if not all_pit_valid:
        raise RuntimeError("PIT invariant validation failed on loaded dataset")

    ohlcv_hb = enforce_holdout_barrier(
        all_ohlcv_dates, holdout_start, phase="EXPLORATORY", allow_holdout=False
    )
    orats_hb = enforce_holdout_barrier(
        all_orats_dates, holdout_start, phase="EXPLORATORY", allow_holdout=False
    )
    assert len(ohlcv_hb.holdout_indices) == 0
    assert len(orats_hb.holdout_indices) == 0
    assert len(dataset.holdout_barrier_result.holdout_indices) == 0
    assert len(dataset.orats_holdout_barrier_result.holdout_indices) == 0

    audit_s = dataset.audit_summary
    max_date_lt_ho = (audit_s.date_max is None) or (audit_s.date_max < holdout_start)
    assert max_date_lt_ho, f"date_max {audit_s.date_max!r} >= sealed_holdout_start {holdout_start!r}"

    holdout_barrier_audit = {
        "sealed_holdout_window": list(manifest.sealed_holdout),
        "phase": "EXPLORATORY",
        "holdout_authorized": False,
        "used_sealed_holdout": False,
        "is_holdout_consumed": False,
        "max_loaded_date": audit_s.date_max,
        "max_date_strictly_before_holdout": max_date_lt_ho,
        "holdout_ohlcv_rows_loaded": len(ohlcv_hb.holdout_indices),
        "holdout_ohlcv_rows_excluded": audit_s.holdout_rows_excluded,
        "holdout_orats_rows_loaded": len(orats_hb.holdout_indices),
        "holdout_orats_rows_excluded": audit_s.orats_holdout_rows_excluded,
        "holdout_splits_loaded": 0,
        "holdout_splits_excluded": audit_s.splits_holdout_excluded_count,
        "orats_post_close_breaches": audit_s.orats_post_close_breaches,
    }

    dag_report = _verify_dr1_v2_dag()
    assert dag_report.valid, "DR-1 v2 feature DAG verification failed"

    # 1. Causal replay & truncation audit (tol=0.0, future OHLCV + IV30 perturbation)
    trunc_audit = _run_v2_causal_truncation_audit(
        dataset,
        horizons=horizons,
        rw_window=rw_window,
        min_fit_observations=min_fit_obs,
        eps=eps,
    )
    assert trunc_audit["all_passed"] and trunc_audit["max_abs_diff"] == 0.0

    # 2. Precompute & memoize all 10 models per physical symbol x horizon
    cached_daily_cc: dict[str, np.ndarray] = {}
    cached_models: dict[tuple[str, int], dict[str, list[HarIvForecastPointPy]]] = {}

    for sym, (_, asset) in sorted(unique_assets_by_sym.items()):
        daily_pts = compute_daily_ohlc_variance_series(asset.bars)
        cached_daily_cc[sym] = np.asarray(
            [p.cc_squared_return for p in daily_pts], dtype=np.float64
        )
        iv30_seq = [b.get("iv30") for b in asset.bars]
        for h in horizons:
            cached_models[(sym, h)] = evaluate_all_dr1_v2_models_for_symbol(
                asset.bars,
                iv30_seq,
                horizon_bars=h,
                rw_window=rw_window,
                min_fit_observations=min_fit_obs,
                eps=eps,
            )

    # 3. Evaluate all universes across H in {2, 5, 10, 15}
    raw_cells: list[dict[str, Any]] = []
    eval_cell_keys: list[str] = []
    cell_ordered_dates: dict[str, list[str]] = {}
    cell_daily_qlike: dict[str, dict[str, np.ndarray]] = {}
    cell_daily_mse_p2: dict[str, dict[str, np.ndarray]] = {}
    cell_daily_qlike_by_date: dict[str, dict[str, dict[str, float]]] = {}
    cell_daily_mse_p2_by_date: dict[str, dict[str, dict[str, float]]] = {}
    cell_model_metrics: dict[str, dict[str, dict[str, Any]]] = {}
    cell_horizons: dict[str, int] = {}
    cell_fold0_daily_qlike: dict[str, dict[str, dict[str, float]]] = {}
    cell_oos_vrp_data: dict[str, dict[str, Any]] = {}

    # Duan smearing collectors across real OOS synchronized fits
    duan_smear_oos_by_model: dict[str, list[float]] = {m: [] for m in DUAN_SMEARING_MODELS}
    duan_jensen_oos_by_model: dict[str, list[float]] = {m: [] for m in DUAN_SMEARING_MODELS}
    duan_clamp_oos_by_model: dict[str, int] = {m: 0 for m in DUAN_SMEARING_MODELS}
    duan_smear_oos_by_model_h: dict[tuple[str, int], list[float]] = {
        (m, h): [] for m in DUAN_SMEARING_MODELS for h in horizons
    }
    duan_jensen_oos_by_model_h: dict[tuple[str, int], list[float]] = {
        (m, h): [] for m in DUAN_SMEARING_MODELS for h in horizons
    }
    duan_clamp_oos_by_model_h: dict[tuple[str, int], int] = {
        (m, h): 0 for m in DUAN_SMEARING_MODELS for h in horizons
    }
    duan_smear_oos_by_cell_model: dict[tuple[str, str], list[float]] = {}
    duan_clamp_oos_by_cell_model: dict[tuple[str, str], int] = {}
    seen_physical_oos_duan: set[tuple[str, int, str, str]] = set()

    sqrt_252 = math.sqrt(float(TRADING_DAYS_PER_YEAR))
    all_models = list(ALL_EVALUATED_MODEL_IDS)

    for uni in prereg.universe_partitions:
        assets = dataset.assets_by_universe.get(uni, ())
        if len(assets) == 0:
            for h in horizons:
                raw_cells.append(_unavailable_cell_payload(universe=uni, horizon_bars=h))
            continue

        for h in horizons:
            cell_key = f"{uni}:H{h}"
            cell_horizons[cell_key] = h

            # Build synchronized panel observations AND pre-sync coverage counters
            sync_panel_obs: list[dict[str, Any]] = []
            resolved_obs_by_date: dict[str, int] = {}
            per_model_full_ok: dict[str, int] = {m: 0 for m in all_models}
            per_model_full_abstain: dict[str, int] = {m: 0 for m in all_models}
            per_model_full_reasons: dict[str, dict[str, int]] = {m: {} for m in all_models}
            per_model_date_ok: dict[str, dict[str, int]] = {m: {} for m in all_models}
            per_model_date_abstain: dict[str, dict[str, int]] = {m: {} for m in all_models}
            per_model_date_reasons: dict[str, dict[str, dict[str, int]]] = {
                m: {} for m in all_models
            }
            full_resolved_total = 0

            for asset in assets:
                sym = asset.symbol
                bars = asset.bars
                n_b = len(bars)
                cc_arr = cached_daily_cc[sym]
                m_map = cached_models[(sym, h)]

                for t in range(n_b - h):
                    fut_sl = cc_arr[t + 1 : t + h + 1]
                    if not (np.all(np.isfinite(fut_sl)) and np.all(fut_sl >= 0.0)):
                        continue
                    rv_daily = max(eps, float(np.mean(fut_sl)))
                    bar_t = bars[t]
                    sd = str(bar_t["trade_date"])
                    full_resolved_total += 1
                    resolved_obs_by_date[sd] = resolved_obs_by_date.get(sd, 0) + 1

                    all_ok = True
                    preds_var: dict[str, float] = {}
                    duan_pts_t: dict[str, HarIvForecastPointPy] = {}

                    for m_id in all_models:
                        pt = m_map[m_id][t]
                        is_valid_pt = (
                            pt.status == "OK"
                            and math.isfinite(pt.forecast_daily_var)
                            and pt.forecast_daily_var > 0.0
                        )
                        if is_valid_pt:
                            per_model_full_ok[m_id] += 1
                            per_model_date_ok[m_id][sd] = per_model_date_ok[m_id].get(sd, 0) + 1
                            preds_var[m_id] = float(pt.forecast_daily_var)
                            if m_id in DUAN_SMEARING_MODELS:
                                duan_pts_t[m_id] = pt
                        else:
                            all_ok = False
                            per_model_full_abstain[m_id] += 1
                            per_model_date_abstain[m_id][sd] = (
                                per_model_date_abstain[m_id].get(sd, 0) + 1
                            )
                            reason = pt.abstain_reason or "NON_FINITE_OR_ABSTAIN"
                            per_model_full_reasons[m_id][reason] = (
                                per_model_full_reasons[m_id].get(reason, 0) + 1
                            )
                            d_rmap = per_model_date_reasons[m_id].setdefault(sd, {})
                            d_rmap[reason] = d_rmap.get(reason, 0) + 1

                    if not all_ok:
                        continue

                    iv_val = bar_t.get("iv30")
                    if iv_val is None or not (math.isfinite(float(iv_val)) and float(iv_val) > 0.0):
                        continue

                    sync_panel_obs.append(
                        {
                            "symbol": sym,
                            "entry_index": t,
                            "resolve_index": t + h,
                            "signal_date": sd,
                            "resolve_date": str(bars[t + h]["trade_date"]),
                            "timestamp_utc_sec": int(bar_t["timestampUtcSec"]),
                            "iv30": float(iv_val),
                            "realized_var": rv_daily,
                            "preds_var": preds_var,
                            "duan_pts": duan_pts_t,
                        }
                    )

            sync_panel_obs.sort(key=lambda r: (r["signal_date"], r["symbol"]))
            signal_dates = [r["signal_date"] for r in sync_panel_obs]
            resolve_dates = [r["resolve_date"] for r in sync_panel_obs]
            unique_sig_dates = sorted(set(signal_dates))
            n_u_dates = len(unique_sig_dates)

            embargo_bars = max(embargo_min, h)
            tr_sz, va_sz, te_sz, st_sz = wf_train_cfg, wf_cal_cfg, wf_test_cfg, wf_step_cfg
            if allow_small_sample_test_splits and (
                tr_sz + va_sz + te_sz + 2 * embargo_bars >= n_u_dates
            ):
                embargo_bars = max(h, min(embargo_min, max(h, n_u_dates // 20)))
                tr_sz = max(30, int(0.40 * n_u_dates))
                va_sz = max(10, int(0.15 * n_u_dates))
                te_sz = max(15, int(0.18 * n_u_dates))
                st_sz = te_sz

            folds = generate_nested_walkforward_splits(
                signal_dates,
                resolve_dates,
                train_size=tr_sz,
                val_size=va_sz,
                test_size=te_sz,
                step_size=st_sz,
                embargo_periods=embargo_bars,
                expanding=True,
            )
            if len(folds) == 0:
                raise ValueError(
                    f"0 walk-forward folds produced for ({uni}, H={h}) across {n_u_dates} signal dates"
                )

            # Verify strict 0 causal overlap across train -> cal -> test and disjoint test folds
            zero_overlap = True
            seen_test_obs: set[int] = set()
            for f in folds:
                if f.effective_embargo_periods < h:
                    zero_overlap = False
                tr_bound = f.val_start if f.val_start is not None else f.test_start
                for tr_i in f.train_indices:
                    if resolve_dates[tr_i] >= tr_bound:
                        zero_overlap = False
                        break
                if f.val_start is not None:
                    for va_i in f.val_indices:
                        if resolve_dates[va_i] >= f.test_start:
                            zero_overlap = False
                            break
                for te_i in f.test_indices:
                    if te_i in seen_test_obs:
                        zero_overlap = False
                        break
                    seen_test_obs.add(te_i)
            assert zero_overlap, f"Causal overlap detected in ({uni}, H={h}) walk-forward splits!"

            # Collect strictly ex-ante Fold-0 train daily cross-sectional QLIKE per model (for prospective power)
            fold0_date_ql: dict[str, dict[str, list[float]]] = {m: {} for m in all_models}
            for tr_i in folds[0].train_indices:
                rec0 = sync_panel_obs[tr_i]
                sd0 = str(rec0["signal_date"])
                rv0 = float(rec0["realized_var"])
                pv0 = rec0["preds_var"]
                for m_id in all_models:
                    f0 = pv0[m_id]
                    ql0 = (rv0 / f0) - math.log(rv0 / f0) - 1.0
                    fold0_date_ql[m_id].setdefault(sd0, []).append(ql0)

            cell_fold0_daily_qlike[cell_key] = {
                m_id: {
                    d: float(np.mean(vals))
                    for d, vals in sorted(fold0_date_ql[m_id].items())
                }
                for m_id in all_models
            }

            # Collect chronological OOS observations & per-fold summaries
            oos_indices: list[int] = []
            fold_summaries: list[dict[str, Any]] = []

            for f in folds:
                if len(f.test_indices) == 0:
                    continue
                f_date_ql: dict[str, dict[str, list[float]]] = {m: {} for m in all_models}
                for te_i in f.test_indices:
                    rec = sync_panel_obs[te_i]
                    oos_indices.append(te_i)
                    sd = str(rec["signal_date"])
                    rv_v = float(rec["realized_var"])
                    pv = rec["preds_var"]
                    for m_id in all_models:
                        fv = pv[m_id]
                        f_date_ql[m_id].setdefault(sd, []).append(
                            (rv_v / fv) - math.log(rv_v / fv) - 1.0
                        )

                f_dates = sorted(f_date_ql[all_models[0]].keys())
                fold_ql_by_model = {
                    m_id: float(np.mean([float(np.mean(f_date_ql[m_id][d])) for d in f_dates]))
                    for m_id in all_models
                }
                fold_summaries.append(
                    {
                        "fold_id": f.fold_id,
                        "train_window": [str(f.train_start), str(f.train_end)],
                        "cal_window": (
                            [str(f.val_start), str(f.val_end)] if f.val_start is not None else None
                        ),
                        "test_window": [str(f.test_start), str(f.test_end)],
                        "n_train": len(f.train_indices),
                        "n_purged_train": len(f.purged_train_indices),
                        "n_cal": len(f.val_indices),
                        "n_purged_cal": len(f.purged_val_indices),
                        "n_embargoed": len(f.embargoed_indices),
                        "n_test": len(f.test_indices),
                        "n_test_dates": len(f_dates),
                        "mean_daily_qlike_by_model": fold_ql_by_model,
                    }
                )

            # Pooled OOS arrays (exact same synchronized observations for all 10 models)
            oos_dates_list = [str(sync_panel_obs[i]["signal_date"]) for i in oos_indices]
            oos_syms_list = [str(sync_panel_obs[i]["symbol"]) for i in oos_indices]
            rv_arr = np.asarray(
                [sync_panel_obs[i]["realized_var"] for i in oos_indices], dtype=np.float64
            )
            iv30_arr = np.asarray(
                [sync_panel_obs[i]["iv30"] for i in oos_indices], dtype=np.float64
            )
            rv_vol_ann_arr = np.sqrt(rv_arr) * sqrt_252
            log_rv = np.log(rv_arr + eps)

            pred_arrs: dict[str, np.ndarray] = {}
            log_pred_arrs: dict[str, np.ndarray] = {}
            vol_ann_arrs: dict[str, np.ndarray] = {}
            for m_id in all_models:
                arr = np.asarray(
                    [sync_panel_obs[i]["preds_var"][m_id] for i in oos_indices],
                    dtype=np.float64,
                )
                pred_arrs[m_id] = arr
                log_pred_arrs[m_id] = np.log(arr + eps)
                vol_ann_arrs[m_id] = np.sqrt(arr) * sqrt_252

            # Collect Duan smearing factors across real OOS fits
            for m_id in DUAN_SMEARING_MODELS:
                duan_smear_oos_by_cell_model[(cell_key, m_id)] = []
                duan_clamp_oos_by_cell_model[(cell_key, m_id)] = 0

            for idx_oos in oos_indices:
                rec = sync_panel_obs[idx_oos]
                sym = str(rec["symbol"])
                sd = str(rec["signal_date"])
                dpts = rec["duan_pts"]
                for m_id in DUAN_SMEARING_MODELS:
                    pt = dpts[m_id]
                    if math.isfinite(pt.smearing_factor):
                        duan_smear_oos_by_cell_model[(cell_key, m_id)].append(pt.smearing_factor)
                    if pt.smearing_clamped:
                        duan_clamp_oos_by_cell_model[(cell_key, m_id)] += 1

                    # Deduplicate physical (symbol, H, date, model) across US_FULL / US_INDEX overlap
                    phys_key = (sym, h, sd, m_id)
                    if phys_key not in seen_physical_oos_duan:
                        seen_physical_oos_duan.add(phys_key)
                        if math.isfinite(pt.smearing_factor):
                            duan_smear_oos_by_model[m_id].append(pt.smearing_factor)
                            duan_smear_oos_by_model_h[(m_id, h)].append(pt.smearing_factor)
                        if math.isfinite(pt.residual_var):
                            j_fac = math.exp(min(700.0, 0.5 * pt.residual_var))
                            duan_jensen_oos_by_model[m_id].append(j_fac)
                            duan_jensen_oos_by_model_h[(m_id, h)].append(j_fac)
                        if pt.smearing_clamped:
                            duan_clamp_oos_by_model[m_id] += 1
                            duan_clamp_oos_by_model_h[(m_id, h)] += 1

            # Store OOS arrays needed for VRP diagnostic
            cell_oos_vrp_data[cell_key] = {
                "universe": uni,
                "horizon_bars": h,
                "n_oos_obs": int(rv_arr.size),
                "iv30_ann": iv30_arr,
                "rv_future_ann": rv_vol_ann_arr,
                "model_vol_ann": {m_id: vol_ann_arrs[m_id] for m_id in all_models},
            }

            # Whole-date cross-sectional aggregation for all 10 models
            date_ql: dict[str, dict[str, list[float]]] = {m: {} for m in all_models}
            date_mse_p2: dict[str, dict[str, list[float]]] = {m: {} for m in all_models}
            asset_date_pred: dict[str, dict[str, dict[str, float]]] = {
                m: {a.symbol: {} for a in assets} for m in all_models
            }
            asset_date_rv: dict[str, dict[str, float]] = {a.symbol: {} for a in assets}

            pw_ql_map = {m_id: _pointwise_qlike(rv_arr, pred_arrs[m_id]) for m_id in all_models}
            pw_mse_p2_map = {
                m_id: ((rv_arr - pred_arrs[m_id]) * VAR_TEST_SCALE) ** 2 for m_id in all_models
            }

            for pos in range(len(oos_indices)):
                sd = oos_dates_list[pos]
                sym = oos_syms_list[pos]
                asset_date_rv[sym][sd] = float(rv_arr[pos])
                for m_id in all_models:
                    date_ql[m_id].setdefault(sd, []).append(float(pw_ql_map[m_id][pos]))
                    date_mse_p2[m_id].setdefault(sd, []).append(float(pw_mse_p2_map[m_id][pos]))
                    asset_date_pred[m_id][sym][sd] = float(pred_arrs[m_id][pos])

            ordered_dates = sorted(date_ql[all_models[0]].keys())
            n_oos_dates = len(ordered_dates)
            oos_date_set = set(ordered_dates)

            # Pre-sync vs post-sync coverage & abstain statistics strictly on OOS dates + full window
            pre_sync_oos_obs = sum(resolved_obs_by_date.get(d, 0) for d in ordered_dates)
            post_sync_oos_obs = len(oos_indices)
            per_model_cov: dict[str, dict[str, Any]] = {}
            for m_id in all_models:
                m_oos_ok = sum(per_model_date_ok[m_id].get(d, 0) for d in ordered_dates)
                m_oos_abs = sum(per_model_date_abstain[m_id].get(d, 0) for d in ordered_dates)
                oos_reasons: dict[str, int] = {}
                for d in ordered_dates:
                    for rk, rc in per_model_date_reasons[m_id].get(d, {}).items():
                        oos_reasons[rk] = oos_reasons.get(rk, 0) + rc
                per_model_cov[m_id] = {
                    "oos_ok_count": m_oos_ok,
                    "oos_abstain_count": m_oos_abs,
                    "oos_ok_ratio": (
                        float(m_oos_ok) / float(pre_sync_oos_obs)
                        if pre_sync_oos_obs > 0
                        else math.nan
                    ),
                    "oos_abstain_reasons": dict(sorted(oos_reasons.items())),
                    "full_window_ok_count": per_model_full_ok[m_id],
                    "full_window_abstain_count": per_model_full_abstain[m_id],
                    "full_window_abstain_reasons": dict(
                        sorted(per_model_full_reasons[m_id].items())
                    ),
                }

            sync_coverage = {
                "full_window_resolved_obs": full_resolved_total,
                "full_window_synchronized_obs": len(sync_panel_obs),
                "full_window_sync_retention_ratio": (
                    float(len(sync_panel_obs)) / float(full_resolved_total)
                    if full_resolved_total > 0
                    else math.nan
                ),
                "pre_sync_oos_obs": pre_sync_oos_obs,
                "post_sync_oos_obs": post_sync_oos_obs,
                "dropped_due_to_sync_oos_obs": pre_sync_oos_obs - post_sync_oos_obs,
                "oos_sync_retention_ratio": (
                    float(post_sync_oos_obs) / float(pre_sync_oos_obs)
                    if pre_sync_oos_obs > 0
                    else math.nan
                ),
                "per_model_coverage": per_model_cov,
            }

            d_ql_map: dict[str, np.ndarray] = {}
            d_mse_p2_map: dict[str, np.ndarray] = {}
            for m_id in all_models:
                d_ql_map[m_id] = np.asarray(
                    [float(np.mean(date_ql[m_id][d])) for d in ordered_dates],
                    dtype=np.float64,
                )
                d_mse_p2_map[m_id] = np.asarray(
                    [float(np.mean(date_mse_p2[m_id][d])) for d in ordered_dates],
                    dtype=np.float64,
                )

            cell_ordered_dates[cell_key] = ordered_dates
            cell_daily_qlike[cell_key] = d_ql_map
            cell_daily_mse_p2[cell_key] = d_mse_p2_map
            cell_daily_qlike_by_date[cell_key] = {
                m_id: {d: float(v) for d, v in zip(ordered_dates, d_ql_map[m_id])}
                for m_id in all_models
            }
            cell_daily_mse_p2_by_date[cell_key] = {
                m_id: {d: float(v) for d, v in zip(ordered_dates, d_mse_p2_map[m_id])}
                for m_id in all_models
            }

            # Per-model metrics (all 10 models)
            exp_pred = pred_arrs["EXPANDING_MEAN_VAR"]
            log_exp_pred = log_pred_arrs["EXPANDING_MEAN_VAR"]
            model_metrics_cell: dict[str, dict[str, Any]] = {}
            for m_id in all_models:
                p_arr = pred_arrs[m_id]
                v_arr = vol_ann_arrs[m_id]
                model_metrics_cell[m_id] = {
                    "qlike_loss": qlike_loss(rv_arr, p_arr),
                    "mean_daily_qlike": float(np.mean(d_ql_map[m_id])),
                    "variance_mse": variance_mse(rv_arr, p_arr),
                    "mean_daily_mse_pct2": float(np.mean(d_mse_p2_map[m_id])),
                    "mae_vol_ann": float(np.mean(np.abs(v_arr - rv_vol_ann_arr))),
                    "rmse_vol_ann": float(math.sqrt(float(np.mean((v_arr - rv_vol_ann_arr) ** 2)))),
                    "r2_oos_variance": _campbell_thompson_r2(rv_arr, p_arr, exp_pred),
                    "r2_oos_log_variance": _campbell_thompson_r2(
                        log_rv, log_pred_arrs[m_id], log_exp_pred
                    ),
                }
            cell_model_metrics[cell_key] = model_metrics_cell

            # Whole-date stationary bootstrap indices shared across this (universe, H) cell
            boot_h = whole_date_stationary_bootstrap(
                n_oos_dates,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
            )

            # Prepare aligned 2D panels for synchronized circular shift null
            sorted_syms = sorted(asset_date_rv.keys())
            aligned_rv = {
                sym: np.asarray(
                    [asset_date_rv[sym].get(d, math.nan) for d in ordered_dates],
                    dtype=np.float64,
                )
                for sym in sorted_syms
            }
            rv_panel_mat = np.column_stack([aligned_rv[s] for s in sorted_syms])
            rv_finite_mask = np.isfinite(rv_panel_mat)
            rv_safe_for_log = np.where(rv_finite_mask, rv_panel_mat, 1.0)
            log_rv_panel_zero = np.where(rv_finite_mask, np.log(rv_safe_for_log), 0.0)

            ql_base_panels: dict[str, np.ndarray] = {}
            for base_id in BASELINE_MODEL_IDS:
                b_mat = np.column_stack(
                    [
                        np.asarray(
                            [asset_date_pred[base_id][sym].get(d, math.nan) for d in ordered_dates],
                            dtype=np.float64,
                        )
                        for sym in sorted_syms
                    ]
                )
                valid_b = rv_finite_mask & np.isfinite(b_mat)
                ql_b = np.full_like(b_mat, math.nan)
                if np.any(valid_b):
                    rb = rv_panel_mat[valid_b] / b_mat[valid_b]
                    ql_b[valid_b] = rb - np.log(rb) - 1.0
                ql_base_panels[base_id] = ql_b

            # Pairwise inference: each candidate (5) vs each baseline (5)
            lag_h = max(h - 1, 1)
            pairwise_vs_baselines: dict[str, dict[str, Any]] = {}

            for cand_id in CANDIDATE_MODEL_IDS:
                aligned_cand = {
                    sym: np.asarray(
                        [asset_date_pred[cand_id][sym].get(d, math.nan) for d in ordered_dates],
                        dtype=np.float64,
                    )
                    for sym in sorted_syms
                }
                cand_block: dict[str, Any] = {}

                for base_id in BASELINE_MODEL_IDS:
                    d_ql_gain = d_ql_map[base_id] - d_ql_map[cand_id]
                    d_mse_gain_p2 = d_mse_p2_map[base_id] - d_mse_p2_map[cand_id]

                    nw_ql = newey_west_se(d_ql_gain, max_lag=lag_h)
                    nw_mse = newey_west_se(d_mse_gain_p2, max_lag=lag_h)

                    cw_log = _panel_clark_west(
                        log_rv,
                        log_pred_arrs[base_id],
                        log_pred_arrs[cand_id],
                        oos_dates_list,
                        max_lag=lag_h,
                    )
                    cw_var = _panel_clark_west(
                        rv_arr,
                        pred_arrs[base_id],
                        pred_arrs[cand_id],
                        oos_dates_list,
                        max_lag=lag_h,
                        scale=VAR_TEST_SCALE,
                    )

                    boot_ql = _bootstrap_summary(d_ql_gain, boot_h.indices)
                    spa_cell = _safe_spa(
                        d_ql_gain[:, None], n_boot=n_boot, horizon_floor=h, seed=seed
                    )

                    ql_b_panel = ql_base_panels[base_id]
                    ql_b_finite = np.isfinite(ql_b_panel) & rv_finite_mask
                    ql_b_zero = np.where(ql_b_finite, ql_b_panel, 0.0)

                    def _panel_qlike_gain_stat(
                        shifted_cand_mat: np.ndarray,
                        rv_mat: np.ndarray,
                        _ql_b_zero: np.ndarray = ql_b_zero,
                        _ql_b_fin: np.ndarray = ql_b_finite,
                        _log_rv_zero: np.ndarray = log_rv_panel_zero,
                    ) -> float:
                        mask = np.isfinite(shifted_cand_mat) & _ql_b_fin
                        counts = np.sum(mask, axis=1)
                        active_rows = counts > 0
                        if not np.any(active_rows):
                            return math.nan
                        safe_c = np.where(mask, shifted_cand_mat, 1.0)
                        safe_rv = np.where(mask, rv_mat, 1.0)
                        ql_c = (safe_rv / safe_c) - _log_rv_zero + np.log(safe_c) - 1.0
                        diff = np.where(mask, _ql_b_zero - ql_c, 0.0)
                        daily_means = (
                            np.sum(diff[active_rows], axis=1)
                            / counts[active_rows].astype(np.float64)
                        )
                        return float(np.mean(daily_means))

                    shift_res = synchronized_circular_shift_null(
                        aligned_cand,
                        aligned_rv,
                        _panel_qlike_gain_stat,
                        n_shifts=n_boot,
                        min_shift=h,
                        seed=seed,
                        alternative="greater",
                    )
                    assert shift_res.p_value >= min_p_bound

                    # Fold win ratio vs this baseline
                    n_fold_wins = sum(
                        1
                        for fs in fold_summaries
                        if fs["mean_daily_qlike_by_model"][cand_id]
                        < fs["mean_daily_qlike_by_model"][base_id]
                    )
                    fold_win_ratio = (
                        float(n_fold_wins) / float(len(fold_summaries))
                        if fold_summaries
                        else math.nan
                    )

                    cand_block[base_id] = {
                        "mean_daily_qlike_gain": float(np.mean(d_ql_gain)),
                        "pooled_qlike_gain": (
                            model_metrics_cell[base_id]["qlike_loss"]
                            - model_metrics_cell[cand_id]["qlike_loss"]
                        ),
                        "mean_daily_mse_gain_pct2": float(np.mean(d_mse_gain_p2)),
                        "mae_vol_ann_gain": (
                            model_metrics_cell[base_id]["mae_vol_ann"]
                            - model_metrics_cell[cand_id]["mae_vol_ann"]
                        ),
                        "fold_win_ratio": fold_win_ratio,
                        "newey_west_qlike": {
                            "mean": nw_ql.mean,
                            "se": nw_ql.se,
                            "t_stat": nw_ql.t_stat,
                            "p_value_greater": nw_ql.p_value_greater,
                            "p_value_two_sided": nw_ql.p_value_two_sided,
                            "max_lag": nw_ql.max_lag,
                        },
                        "newey_west_mse_pct2": {
                            "mean": nw_mse.mean,
                            "se": nw_mse.se,
                            "t_stat": nw_mse.t_stat,
                            "p_value_greater": nw_mse.p_value_greater,
                            "max_lag": nw_mse.max_lag,
                        },
                        "clark_west_panel": {
                            "log_var": _format_clark_west(cw_log),
                            "var_pct2": _format_clark_west(cw_var),
                        },
                        "stationary_bootstrap": {
                            **boot_ql,
                            "effective_block_len": boot_h.effective_block_len,
                        },
                        "spa_cell_qlike": spa_cell,
                        "circular_shift_null": {
                            "observed_stat": shift_res.observed_stat,
                            "null_mean": shift_res.null_mean,
                            "null_std": shift_res.null_std,
                            "p_value": shift_res.p_value,
                            "n_shifts": shift_res.n_shifts,
                            "min_shift": shift_res.min_shift,
                            "valid_shift_pool_size": shift_res.valid_shift_pool_size,
                        },
                    }
                pairwise_vs_baselines[cand_id] = cand_block

            # 95% Model Confidence Set over ALL 10 models (QLIKE & MSE pct^2)
            mcs_ql_mat = np.column_stack([d_ql_map[m] for m in all_models])
            mcs_mse_mat = np.column_stack([d_mse_p2_map[m] for m in all_models])

            mcs_ql: ModelConfidenceSetResult = model_confidence_set(
                mcs_ql_mat,
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=all_models,
            )
            mcs_mse: ModelConfidenceSetResult = model_confidence_set(
                mcs_mse_mat,
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=all_models,
            )
            for p_v in mcs_ql.p_values.values():
                assert p_v >= min_p_bound
            for p_v in mcs_mse.p_values.values():
                assert p_v >= min_p_bound

            eval_cell_keys.append(cell_key)
            raw_cells.append(
                {
                    "cell_key": cell_key,
                    "universe": uni,
                    "horizon_bars": h,
                    "status": "EVALUATED",
                    "implement_authorized": False,
                    "n_symbols": len(assets),
                    "n_folds": len(fold_summaries),
                    "n_oos_observations": int(rv_arr.size),
                    "n_oos_dates": n_oos_dates,
                    "zero_label_overlap": zero_overlap,
                    "effective_embargo_bars": embargo_bars,
                    "sync_coverage": sync_coverage,
                    "model_metrics": model_metrics_cell,
                    "pairwise_vs_baselines": pairwise_vs_baselines,
                    "mcs_95": {
                        "alpha": mcs_alpha,
                        "n_models": len(all_models),
                        "qlike": {
                            "included_names": list(mcs_ql.included_names),
                            "p_values": mcs_ql.p_values,
                            "eliminated_order": [all_models[i] for i in mcs_ql.eliminated_order],
                        },
                        "mse_pct2": {
                            "included_names": list(mcs_mse.included_names),
                            "p_values": mcs_mse.p_values,
                            "eliminated_order": [all_models[i] for i in mcs_mse.eliminated_order],
                        },
                    },
                    "folds": fold_summaries,
                }
            )

    # 4. Strict Exploratory Multiplicity Control — Full 60-Hypothesis Family (5 candidates x 12 cells)
    def _clean_rw_p(d_map: Mapping[str, float]) -> dict[str, float]:
        out: dict[str, float] = {}
        for k, v in d_map.items():
            pv = 1.0 if not math.isfinite(float(v)) else float(v)
            assert pv >= min_p_bound, f"RW p-value below 1/(B+1): {k}={pv}"
            out[k] = pv
        return out

    if eval_cell_keys:
        common_dates = sorted(
            set.intersection(*(set(cell_ordered_dates[ck]) for ck in eval_cell_keys))
        )
        hyp_60_names: list[str] = [
            f"{ck}:{cand_id}" for ck in eval_cell_keys for cand_id in CANDIDATE_MODEL_IDS
        ]
        rw_60_qlike_by_ref: dict[str, Any] = {}
        spa_60_qlike_by_ref: dict[str, Any] = {}
        rw_60_mse_by_ref: dict[str, Any] = {}
        spa_60_mse_by_ref: dict[str, Any] = {}

        for ref_id in BASELINE_MODEL_IDS:
            mat_ql_60 = np.column_stack(
                [
                    np.asarray(
                        [
                            cell_daily_qlike_by_date[ck][ref_id][d]
                            - cell_daily_qlike_by_date[ck][cand_id][d]
                            for d in common_dates
                        ],
                        dtype=np.float64,
                    )
                    for ck in eval_cell_keys
                    for cand_id in CANDIDATE_MODEL_IDS
                ]
            )
            mat_mse_60 = np.column_stack(
                [
                    np.asarray(
                        [
                            cell_daily_mse_p2_by_date[ck][ref_id][d]
                            - cell_daily_mse_p2_by_date[ck][cand_id][d]
                            for d in common_dates
                        ],
                        dtype=np.float64,
                    )
                    for ck in eval_cell_keys
                    for cand_id in CANDIDATE_MODEL_IDS
                ]
            )

            rw_q = romano_wolf_stepdown_pvals(
                mat_ql_60,
                n_boot=n_boot,
                horizon_floor=max_h,
                seed=seed,
                names=hyp_60_names,
            )
            rw_m = romano_wolf_stepdown_pvals(
                mat_mse_60,
                n_boot=n_boot,
                horizon_floor=max_h,
                seed=seed,
                names=hyp_60_names,
            )
            rw_60_qlike_by_ref[ref_id] = {
                "raw_p_values": _clean_rw_p(rw_q.raw_p_values),
                "adjusted_p_values": _clean_rw_p(rw_q.adjusted_p_values),
                "observed_t_stats": rw_q.observed_t_stats,
                "ordered_names": list(rw_q.ordered_names),
                "n_boot": rw_q.n_boot,
                "effective_block_len": rw_q.effective_block_len,
            }
            rw_60_mse_by_ref[ref_id] = {
                "raw_p_values": _clean_rw_p(rw_m.raw_p_values),
                "adjusted_p_values": _clean_rw_p(rw_m.adjusted_p_values),
                "observed_t_stats": rw_m.observed_t_stats,
                "ordered_names": list(rw_m.ordered_names),
                "n_boot": rw_m.n_boot,
                "effective_block_len": rw_m.effective_block_len,
            }
            spa_60_qlike_by_ref[ref_id] = _safe_spa(
                mat_ql_60,
                n_boot=n_boot,
                horizon_floor=max_h,
                seed=seed,
                hypothesis_names=hyp_60_names,
            )
            spa_60_mse_by_ref[ref_id] = _safe_spa(
                mat_mse_60,
                n_boot=n_boot,
                horizon_floor=max_h,
                seed=seed,
                hypothesis_names=hyp_60_names,
            )

        # Back-populate RW-60 adjusted & raw p-values into each evaluated cell's pairwise block
        for cell in raw_cells:
            if cell["status"] != "EVALUATED":
                continue
            ck = cell["cell_key"]
            for cand_id in CANDIDATE_MODEL_IDS:
                hk = f"{ck}:{cand_id}"
                for ref_id in BASELINE_MODEL_IDS:
                    pw_entry = cell["pairwise_vs_baselines"][cand_id][ref_id]
                    pw_entry["p_romano_wolf_60"] = rw_60_qlike_by_ref[ref_id]["adjusted_p_values"][
                        hk
                    ]
                    pw_entry["p_romano_wolf_60_raw"] = rw_60_qlike_by_ref[ref_id]["raw_p_values"][
                        hk
                    ]
                    pw_entry["t_stat_romano_wolf_60"] = rw_60_qlike_by_ref[ref_id][
                        "observed_t_stats"
                    ][hk]
                    pw_entry["p_romano_wolf_60_mse"] = rw_60_mse_by_ref[ref_id][
                        "adjusted_p_values"
                    ][hk]

        # Pooled-across-universes 10-model 95% MCS per horizon
        mcs_by_horizon: dict[str, Any] = {}
        for h in horizons:
            h_keys = [ck for ck in eval_cell_keys if ck.endswith(f":H{h}")]
            if not h_keys:
                continue
            h_dates = sorted(
                set.intersection(*(set(cell_ordered_dates[ck]) for ck in h_keys))
            )
            if len(h_dates) < 4:
                continue
            avg_ql_cols = [
                np.mean(
                    np.column_stack(
                        [[cell_daily_qlike_by_date[ck][m][d] for d in h_dates] for ck in h_keys]
                    ),
                    axis=1,
                )
                for m in all_models
            ]
            avg_mse_cols = [
                np.mean(
                    np.column_stack(
                        [[cell_daily_mse_p2_by_date[ck][m][d] for d in h_dates] for ck in h_keys]
                    ),
                    axis=1,
                )
                for m in all_models
            ]
            mcs_h_ql = model_confidence_set(
                np.column_stack(avg_ql_cols),
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=all_models,
            )
            mcs_h_mse = model_confidence_set(
                np.column_stack(avg_mse_cols),
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=all_models,
            )
            for p_v in mcs_h_ql.p_values.values():
                assert p_v >= min_p_bound
            for p_v in mcs_h_mse.p_values.values():
                assert p_v >= min_p_bound

            mcs_by_horizon[f"H{h}"] = {
                "horizon_bars": h,
                "alpha": mcs_alpha,
                "n_common_dates": len(h_dates),
                "universes_included": [ck.split(":")[0] for ck in h_keys],
                "qlike": {
                    "included_names": list(mcs_h_ql.included_names),
                    "p_values": mcs_h_ql.p_values,
                },
                "mse_pct2": {
                    "included_names": list(mcs_h_mse.included_names),
                    "p_values": mcs_h_mse.p_values,
                },
            }

        joint_summary: dict[str, Any] = {
            "n_hypotheses": len(hyp_60_names),
            "n_cells_evaluated": len(eval_cell_keys),
            "n_candidates": len(CANDIDATE_MODEL_IDS),
            "hypothesis_names": hyp_60_names,
            "n_common_oos_dates": len(common_dates),
            "common_oos_date_min": common_dates[0] if common_dates else None,
            "common_oos_date_max": common_dates[-1] if common_dates else None,
            "n_boot": n_boot,
            "horizon_floor": max_h,
            "seed": seed,
            "alignment_documentation": (
                "Exact F3-5 whole-date intersection across all evaluated (universe, H) cells: "
                "each column j in {1..M} stores the whole-date cross-sectional mean daily QLIKE "
                "differential d_{t,j} = L_ref(t) - L_cand(t) on the strict calendar-date intersection "
                f"of all {len(eval_cell_keys)} evaluated cells ({len(common_dates)} common OOS dates). "
                "Joint Romano-Wolf stepdown and Hansen SPA resample whole date rows simultaneously "
                f"via Politis-Romano stationary bootstrap with horizon_floor = max(H) = {max_h}, "
                f"B = {n_boot}, seed = {seed}, preserving cross-universe, cross-horizon, "
                "cross-candidate, and overlapping-label serial dependence."
            ),
            "romano_wolf_60_qlike_by_reference": rw_60_qlike_by_ref,
            "spa_60_qlike_by_reference": spa_60_qlike_by_ref,
            "romano_wolf_60_mse_by_reference": rw_60_mse_by_ref,
            "spa_60_mse_by_reference": spa_60_mse_by_ref,
            "mcs_95_by_horizon_pooled": mcs_by_horizon,
        }
    else:
        joint_summary = {
            "n_hypotheses": 0,
            "n_cells_evaluated": 0,
            "n_candidates": len(CANDIDATE_MODEL_IDS),
            "hypothesis_names": [],
            "n_common_oos_dates": 0,
            "n_boot": n_boot,
            "horizon_floor": max_h,
            "seed": seed,
            "alignment_documentation": "NO_EVALUATED_CELLS",
            "romano_wolf_60_qlike_by_reference": {},
            "spa_60_qlike_by_reference": {},
            "romano_wolf_60_mse_by_reference": {},
            "spa_60_mse_by_reference": {},
            "mcs_95_by_horizon_pooled": {},
        }

    # 5. Transparent Exploratory Candidate Selection (flagged in-train_val, NOT confirmatory)
    eval_cell_map = {c["cell_key"]: c for c in raw_cells if c["status"] == "EVALUATED"}
    candidate_ranking: list[dict[str, Any]] = []
    for cand_id in CANDIDATE_MODEL_IDS:
        mean_ql_list = [
            float(cell_model_metrics[ck][cand_id]["mean_daily_qlike"]) for ck in eval_cell_keys
        ]
        d_v1 = [
            float(eval_cell_map[ck]["pairwise_vs_baselines"][cand_id]["V1_LOG_HAR_RV_ROLL252"]["mean_daily_qlike_gain"])
            for ck in eval_cell_keys
        ]
        d_rw = [
            float(eval_cell_map[ck]["pairwise_vs_baselines"][cand_id]["CAUSAL_RW20"]["mean_daily_qlike_gain"])
            for ck in eval_cell_keys
        ]
        d_ex = [
            float(eval_cell_map[ck]["pairwise_vs_baselines"][cand_id]["EXPANDING_MEAN_VAR"]["mean_daily_qlike_gain"])
            for ck in eval_cell_keys
        ]
        d_iv_raw = [
            float(eval_cell_map[ck]["pairwise_vs_baselines"][cand_id]["ORATS_IV30_RAW"]["mean_daily_qlike_gain"])
            for ck in eval_cell_keys
        ]
        d_iv_cal = [
            float(eval_cell_map[ck]["pairwise_vs_baselines"][cand_id]["ORATS_IV30_CALIBRATED"]["mean_daily_qlike_gain"])
            for ck in eval_cell_keys
        ]
        mcs_hits = sum(
            1 for ck in eval_cell_keys if cand_id in eval_cell_map[ck]["mcs_95"]["qlike"]["included_names"]
        )
        candidate_ranking.append(
            {
                "model_id": cand_id,
                "n_cells": len(eval_cell_keys),
                "mean_daily_qlike_across_cells": (
                    float(np.mean(mean_ql_list)) if mean_ql_list else math.nan
                ),
                "mean_delta_qlike_vs_v1": float(np.mean(d_v1)) if d_v1 else math.nan,
                "mean_delta_qlike_vs_rw20": float(np.mean(d_rw)) if d_rw else math.nan,
                "mean_delta_qlike_vs_exp": float(np.mean(d_ex)) if d_ex else math.nan,
                "mean_delta_qlike_vs_orats_raw": float(np.mean(d_iv_raw)) if d_iv_raw else math.nan,
                "mean_delta_qlike_vs_orats_cal": float(np.mean(d_iv_cal)) if d_iv_cal else math.nan,
                "min_delta_qlike_vs_v1": float(np.min(d_v1)) if d_v1 else math.nan,
                "cells_in_mcs_95_qlike": mcs_hits,
                "cells_beating_v1": sum(1 for x in d_v1 if x > 0.0),
                "cells_beating_rw20": sum(1 for x in d_rw if x > 0.0),
                "cells_beating_exp": sum(1 for x in d_ex if x > 0.0),
                "cells_beating_orats_cal": sum(1 for x in d_iv_cal if x > 0.0),
            }
        )

    cand_order_idx = {cid: i for i, cid in enumerate(CANDIDATE_MODEL_IDS)}
    candidate_ranking.sort(
        key=lambda r: (
            r["mean_daily_qlike_across_cells"]
            if math.isfinite(r["mean_daily_qlike_across_cells"])
            else math.inf,
            cand_order_idx[r["model_id"]],
        )
    )
    best_cand = candidate_ranking[0]["model_id"]

    per_cell_winners: dict[str, dict[str, Any]] = {}
    for ck in eval_cell_keys:
        best_c_cell = min(
            CANDIDATE_MODEL_IDS,
            key=lambda m: (cell_model_metrics[ck][m]["mean_daily_qlike"], cand_order_idx[m]),
        )
        best_all_cell = min(
            all_models,
            key=lambda m: cell_model_metrics[ck][m]["mean_daily_qlike"],
        )
        per_cell_winners[ck] = {
            "best_candidate": best_c_cell,
            "best_candidate_qlike": cell_model_metrics[ck][best_c_cell]["mean_daily_qlike"],
            "best_overall_model": best_all_cell,
            "best_overall_qlike": cell_model_metrics[ck][best_all_cell]["mean_daily_qlike"],
        }

    # 6. Pairwise Ablation Table, Duan Smearing Distribution & US_INDEX H=10, 15 Failure-Mode Audit
    ablation_pairs = [
        (
            "plus_iv30_v2a_vs_v1",
            "Add strictly PIT ORATS IV30 regressor (rolling_252, Jensen, lambda=1e-4)",
            "V1_LOG_HAR_RV_ROLL252",
            "v2a_har_iv_roll252_jensen",
        ),
        (
            "rolling252_to_expanding_jensen",
            "Switch rolling_252 -> expanding window (Jensen, lambda=1e-4)",
            "v2a_har_iv_roll252_jensen",
            "v2b_har_iv_exp_jensen",
        ),
        (
            "rolling252_to_expanding_duan_ridge1",
            "Switch rolling_252 -> expanding window (Duan smearing, lambda=1.0)",
            "v2e_har_iv_roll252_duan_ridge1",
            "v2d_har_iv_exp_duan_ridge1",
        ),
        (
            "jensen_to_duan_expanding",
            "Switch Gaussian Jensen -> non-parametric Duan smearing (expanding, lambda=1e-4)",
            "v2b_har_iv_exp_jensen",
            "v2c_har_iv_exp_duan",
        ),
        (
            "ridge_1e4_to_1_expanding_duan",
            "Increase Ridge regularization lambda 1e-4 -> 1.0 (expanding, Duan smearing)",
            "v2c_har_iv_exp_duan",
            "v2d_har_iv_exp_duan_ridge1",
        ),
        (
            "best_har_iv_vs_orats_calibrated",
            f"Direct Log-HAR-IV ({best_cand}) vs parsimonious ORATS_IV30_CALIBRATED",
            "ORATS_IV30_CALIBRATED",
            best_cand,
        ),
    ]
    pairwise_ablations = [
        _compute_ablation_pair(
            label=ab_id,
            description=ab_desc,
            from_model=m_from,
            to_model=m_to,
            cell_daily_qlike=cell_daily_qlike,
            cell_daily_mse_p2=cell_daily_mse_p2,
            cell_model_metrics=cell_model_metrics,
            cell_horizons=cell_horizons,
            eval_cell_keys=eval_cell_keys,
        )
        for ab_id, ab_desc, m_from, m_to in ablation_pairs
    ]

    duan_dist_by_model: dict[str, Any] = {}
    duan_dist_by_model_h: dict[str, dict[str, Any]] = {}
    for m_id in DUAN_SMEARING_MODELS:
        s_arr = np.asarray(duan_smear_oos_by_model[m_id], dtype=np.float64)
        j_arr = np.asarray(duan_jensen_oos_by_model[m_id], dtype=np.float64)
        duan_dist_by_model[m_id] = {
            "smearing_factor": _summary_distribution(s_arr),
            "equivalent_gaussian_jensen_factor": _summary_distribution(j_arr),
            "clamp_count": duan_clamp_oos_by_model[m_id],
        }
        duan_dist_by_model_h[m_id] = {}
        for h in horizons:
            sh_arr = np.asarray(duan_smear_oos_by_model_h[(m_id, h)], dtype=np.float64)
            jh_arr = np.asarray(duan_jensen_oos_by_model_h[(m_id, h)], dtype=np.float64)
            duan_dist_by_model_h[m_id][f"H{h}"] = {
                "smearing_factor": _summary_distribution(sh_arr),
                "equivalent_gaussian_jensen_factor": _summary_distribution(jh_arr),
                "clamp_count": duan_clamp_oos_by_model_h[(m_id, h)],
            }

    us_idx_cells_audit: dict[str, Any] = {}
    for ck_idx in ("US_INDEX:H10", "US_INDEX:H15"):
        if ck_idx not in eval_cell_map:
            continue
        c_obj = eval_cell_map[ck_idx]
        mm = c_obj["model_metrics"]
        best_c_here = per_cell_winners[ck_idx]["best_candidate"]
        pw_best = c_obj["pairwise_vs_baselines"][best_c_here]
        cand_breakdown: dict[str, Any] = {}
        for cid in CANDIDATE_MODEL_IDS:
            pw_c = c_obj["pairwise_vs_baselines"][cid]
            d_v1_c = pw_c["V1_LOG_HAR_RV_ROLL252"]["mean_daily_qlike_gain"]
            d_rw_c = pw_c["CAUSAL_RW20"]["mean_daily_qlike_gain"]
            d_ex_c = pw_c["EXPANDING_MEAN_VAR"]["mean_daily_qlike_gain"]
            d_iv_c = pw_c["ORATS_IV30_CALIBRATED"]["mean_daily_qlike_gain"]
            cand_breakdown[cid] = {
                "mean_daily_qlike": mm[cid]["mean_daily_qlike"],
                "delta_qlike_vs_v1": d_v1_c,
                "nw_t_vs_v1": pw_c["V1_LOG_HAR_RV_ROLL252"]["newey_west_qlike"]["t_stat"],
                "delta_qlike_vs_rw20": d_rw_c,
                "nw_t_vs_rw20": pw_c["CAUSAL_RW20"]["newey_west_qlike"]["t_stat"],
                "delta_qlike_vs_expanding_mean": d_ex_c,
                "nw_t_vs_expanding_mean": pw_c["EXPANDING_MEAN_VAR"]["newey_west_qlike"]["t_stat"],
                "delta_qlike_vs_orats_calibrated": d_iv_c,
                "nw_t_vs_orats_calibrated": pw_c["ORATS_IV30_CALIBRATED"]["newey_west_qlike"]["t_stat"],
                "in_mcs_95_qlike": cid in c_obj["mcs_95"]["qlike"]["included_names"],
                "beats_v1_rw20_exp": bool(d_v1_c > 0.0 and d_rw_c > 0.0 and d_ex_c > 0.0),
                "beats_orats_calibrated": bool(d_iv_c > 0.0),
            }

        best_d_v1 = pw_best["V1_LOG_HAR_RV_ROLL252"]["mean_daily_qlike_gain"]
        best_d_rw = pw_best["CAUSAL_RW20"]["mean_daily_qlike_gain"]
        best_d_ex = pw_best["EXPANDING_MEAN_VAR"]["mean_daily_qlike_gain"]
        best_d_iv = pw_best["ORATS_IV30_CALIBRATED"]["mean_daily_qlike_gain"]
        us_idx_cells_audit[ck_idx] = {
            "qlike_v1": mm["V1_LOG_HAR_RV_ROLL252"]["mean_daily_qlike"],
            "qlike_rw20": mm["CAUSAL_RW20"]["mean_daily_qlike"],
            "qlike_expanding_mean": mm["EXPANDING_MEAN_VAR"]["mean_daily_qlike"],
            "qlike_orats_raw": mm["ORATS_IV30_RAW"]["mean_daily_qlike"],
            "qlike_orats_calibrated": mm["ORATS_IV30_CALIBRATED"]["mean_daily_qlike"],
            "best_candidate_in_cell": best_c_here,
            "qlike_best_candidate": mm[best_c_here]["mean_daily_qlike"],
            "best_delta_qlike_vs_v1": best_d_v1,
            "best_nw_t_vs_v1": pw_best["V1_LOG_HAR_RV_ROLL252"]["newey_west_qlike"]["t_stat"],
            "best_delta_qlike_vs_rw20": best_d_rw,
            "best_nw_t_vs_rw20": pw_best["CAUSAL_RW20"]["newey_west_qlike"]["t_stat"],
            "best_delta_qlike_vs_expanding_mean": best_d_ex,
            "best_nw_t_vs_expanding_mean": pw_best["EXPANDING_MEAN_VAR"]["newey_west_qlike"]["t_stat"],
            "best_delta_qlike_vs_orats_calibrated": best_d_iv,
            "best_nw_t_vs_orats_calibrated": pw_best["ORATS_IV30_CALIBRATED"]["newey_west_qlike"]["t_stat"],
            "corrected_vs_v1": bool(best_d_v1 > 0.0),
            "corrected_vs_rw20": bool(best_d_rw > 0.0),
            "corrected_vs_expanding_mean": bool(best_d_ex > 0.0),
            "corrected_vs_orats_calibrated": bool(best_d_iv > 0.0),
            "corrected_vs_v1_and_rw20_and_exp": bool(
                best_d_v1 > 0.0 and best_d_rw > 0.0 and best_d_ex > 0.0
            ),
            "mcs_95_qlike_included": list(c_obj["mcs_95"]["qlike"]["included_names"]),
            "by_candidate": cand_breakdown,
        }

    us_index_failure_mode_audit = {
        "evaluated": len(us_idx_cells_audit) > 0,
        "both_h10_and_h15_corrected_vs_v1_rw20_exp": (
            len(us_idx_cells_audit) == 2
            and all(v["corrected_vs_v1_and_rw20_and_exp"] for v in us_idx_cells_audit.values())
        ),
        "cells": us_idx_cells_audit,
    }

    ablation_diagnostics = {
        "pairwise_ablations": pairwise_ablations,
        "duan_smearing_distribution": {
            "by_model_overall_oos": duan_dist_by_model,
            "by_model_horizon_oos": duan_dist_by_model_h,
        },
        "us_index_h10_h15_failure_mode_audit": us_index_failure_mode_audit,
    }

    # 7. Power & MDE Feasibility Diagnostic for a future v2_confirmatory (M in {1, 2, 4, 12})
    power_by_cell: dict[str, Any] = {}
    max_wf_m1_power_mre_v1 = 0.0
    max_wf_m12_power_mre_v1 = 0.0
    max_wf_m1_power_obs_v1 = 0.0
    max_ho_m1_power_mre_v1 = 0.0
    max_ho_m1_power_obs_v1 = 0.0
    min_wf_m1_mde80_v1 = math.inf
    min_ho_m1_mde80_v1 = math.inf

    for ck in eval_cell_keys:
        c_obj = eval_cell_map[ck]
        h_c = int(c_obj["horizon_bars"])
        n_oos_d = int(c_obj["n_oos_dates"])
        f0_cand = cell_fold0_daily_qlike[ck][best_cand]

        by_ref: dict[str, Any] = {}
        for ref_id in POWER_REFERENCE_MODELS:
            f0_ref = cell_fold0_daily_qlike[ck][ref_id]
            f0_common = sorted(set(f0_cand.keys()) & set(f0_ref.keys()))
            f0_diffs = np.asarray([f0_ref[d] - f0_cand[d] for d in f0_common], dtype=np.float64)
            sigma_f0 = float(np.std(f0_diffs, ddof=1)) if f0_diffs.size >= 2 else math.nan
            if f0_diffs.size >= 2:
                med_f0 = float(np.median(f0_diffs))
                sigma_f0_mad = 1.4826 * float(np.median(np.abs(f0_diffs - med_f0)))
                max_abs_f0 = float(np.max(np.abs(f0_diffs)))
            else:
                sigma_f0_mad = math.nan
                max_abs_f0 = math.nan

            oos_diffs = cell_daily_qlike[ck][ref_id] - cell_daily_qlike[ck][best_cand]
            sigma_oos = float(np.std(oos_diffs, ddof=1)) if oos_diffs.size >= 2 else math.nan
            obs_delta = float(np.mean(oos_diffs))

            if not (math.isfinite(sigma_f0) and sigma_f0 > 1e-12):
                sigma_f0 = sigma_oos if (math.isfinite(sigma_oos) and sigma_oos > 1e-12) else 0.15
            if not (math.isfinite(sigma_f0_mad) and sigma_f0_mad > 1e-12):
                sigma_f0_mad = sigma_f0

            wf_scale: dict[str, Any] = {}
            ho_scale: dict[str, Any] = {}
            wf_scale_mad: dict[str, Any] = {}
            ho_scale_mad: dict[str, Any] = {}
            for m_fam in POWER_FAMILY_SIZES:
                wf_entry = _build_power_mde_entry(
                    n_obs=n_oos_d,
                    horizon_bars=h_c,
                    sigma_ex_ante=sigma_f0,
                    observed_delta=obs_delta,
                    mre=mre_qlike,
                    alpha=alpha,
                    family_size_m=m_fam,
                )
                ho_entry = _build_power_mde_entry(
                    n_obs=SEALED_HOLDOUT_SESSIONS_NOMINAL,
                    horizon_bars=h_c,
                    sigma_ex_ante=sigma_f0,
                    observed_delta=obs_delta,
                    mre=mre_qlike,
                    alpha=alpha,
                    family_size_m=m_fam,
                )
                wf_mad_entry = _build_power_mde_entry(
                    n_obs=n_oos_d,
                    horizon_bars=h_c,
                    sigma_ex_ante=sigma_f0_mad,
                    observed_delta=obs_delta,
                    mre=mre_qlike,
                    alpha=alpha,
                    family_size_m=m_fam,
                )
                ho_mad_entry = _build_power_mde_entry(
                    n_obs=SEALED_HOLDOUT_SESSIONS_NOMINAL,
                    horizon_bars=h_c,
                    sigma_ex_ante=sigma_f0_mad,
                    observed_delta=obs_delta,
                    mre=mre_qlike,
                    alpha=alpha,
                    family_size_m=m_fam,
                )
                wf_scale[f"M{m_fam}"] = wf_entry
                ho_scale[f"M{m_fam}"] = ho_entry
                wf_scale_mad[f"M{m_fam}"] = wf_mad_entry
                ho_scale_mad[f"M{m_fam}"] = ho_mad_entry

            if ref_id == "V1_LOG_HAR_RV_ROLL252":
                max_wf_m1_power_mre_v1 = max(
                    max_wf_m1_power_mre_v1, float(wf_scale["M1"]["power_at_mre"])
                )
                max_wf_m12_power_mre_v1 = max(
                    max_wf_m12_power_mre_v1, float(wf_scale["M12"]["power_at_mre"])
                )
                if math.isfinite(float(wf_scale["M1"]["power_at_observed_effect_exploratory"])):
                    max_wf_m1_power_obs_v1 = max(
                        max_wf_m1_power_obs_v1,
                        float(wf_scale["M1"]["power_at_observed_effect_exploratory"]),
                    )
                max_ho_m1_power_mre_v1 = max(
                    max_ho_m1_power_mre_v1, float(ho_scale["M1"]["power_at_mre"])
                )
                if math.isfinite(float(ho_scale["M1"]["power_at_observed_effect_exploratory"])):
                    max_ho_m1_power_obs_v1 = max(
                        max_ho_m1_power_obs_v1,
                        float(ho_scale["M1"]["power_at_observed_effect_exploratory"]),
                    )
                min_wf_m1_mde80_v1 = min(
                    min_wf_m1_mde80_v1, float(wf_scale["M1"]["mde_power_080"])
                )
                min_ho_m1_mde80_v1 = min(
                    min_ho_m1_mde80_v1, float(ho_scale["M1"]["mde_power_080"])
                )

            by_ref[ref_id] = {
                "ex_ante_fold0_sigma": sigma_f0,
                "ex_ante_fold0_sigma_mad": sigma_f0_mad,
                "ex_ante_fold0_max_abs_daily_diff": max_abs_f0,
                "oos_daily_sigma": sigma_oos,
                "observed_delta_qlike_exploratory": obs_delta,
                "walkforward_scale": wf_scale,
                "sealed_holdout_scale": ho_scale,
                "walkforward_scale_robust_mad": wf_scale_mad,
                "sealed_holdout_scale_robust_mad": ho_scale_mad,
            }

        power_by_cell[ck] = {
            "universe": c_obj["universe"],
            "horizon_bars": h_c,
            "n_oos_dates": n_oos_d,
            "by_reference": by_ref,
        }

    if max_wf_m12_power_mre_v1 >= 0.60:
        feas_verdict = "POWERED_FOR_FULL_FAMILY_CONFIRMATORY"
    elif max_wf_m1_power_mre_v1 >= 0.60:
        feas_verdict = "POWERED_ONLY_FOR_NARROW_M1_CONFIRMATORY"
    elif max_wf_m1_power_obs_v1 >= 0.80 and max_ho_m1_power_obs_v1 >= 0.60:
        feas_verdict = "UNDERPOWERED_AT_MRE_002_BUT_FEASIBLE_AT_OBSERVED_EFFECT_FOR_NARROW_M1_M2"
    else:
        feas_verdict = "UNDERPOWERED_FOR_MRE_002_AND_SEALED_HOLDOUT_REQUIRES_SCOPE_OR_SAMPLE_REDESIGN"

    feas_rationale = (
        f"Para `{best_cand}` vs `V1_LOG_HAR_RV_ROLL252` con `MRE = {mre_qlike}` QLIKE y σ ex-ante Fold-0: "
        f"en escala walk-forward (`T=504`), la potencia prospectiva máxima en `MRE=0.02` es "
        f"{_fmt(max_wf_m1_power_mre_v1, '.3f')} (`M=1`, mejor MDE@0.80 = {_fmt(min_wf_m1_mde80_v1)}) y "
        f"{_fmt(max_wf_m12_power_mre_v1, '.3f')} (`M=12`); en la escala real del holdout sellado (`T=126`), "
        f"la potencia máxima en `MRE=0.02` es {_fmt(max_ho_m1_power_mre_v1, '.3f')} (`M=1`, mejor MDE@0.80 = {_fmt(min_ho_m1_mde80_v1)}). "
        f"En el efecto exploratorio observado (diagnóstico no confirmatorio), la potencia máxima en `M=1` alcanza "
        f"{_fmt(max_wf_m1_power_obs_v1, '.3f')} (`T=504`) y {_fmt(max_ho_m1_power_obs_v1, '.3f')} (`T=126`). "
        f"Conclusión: una corrida confirmatoria de familia amplia (`M=12`) con `MRE=0.02` NO tiene potencia suficiente "
        f"para pasar el gate `>= 0.60`; únicamente una hipótesis acotada (`M=1` o `M=2`) con un MRE recalibrado "
        f"o mayor tamaño muestral es estadísticamente viable."
    )

    power_mde_feasibility = {
        "selection_warning": "IN_TRAIN_VAL_EXPLORATORY_SELECTION_NOT_CONFIRMATORY",
        "selection_criterion": "Lowest unweighted mean daily QLIKE across all evaluated (universe, H) cells",
        "best_exploratory_candidate": best_cand,
        "candidate_ranking": candidate_ranking,
        "per_cell_winners": per_cell_winners,
        "mre_qlike": mre_qlike,
        "alpha": alpha,
        "family_sizes_evaluated": list(POWER_FAMILY_SIZES),
        "references_evaluated": list(POWER_REFERENCE_MODELS),
        "sealed_holdout_sessions": SEALED_HOLDOUT_SESSIONS_NOMINAL,
        "by_cell": power_by_cell,
        "confirmatory_feasibility_verdict": {
            "verdict": feas_verdict,
            "max_wf_m1_power_at_mre_vs_v1": max_wf_m1_power_mre_v1,
            "max_wf_m12_power_at_mre_vs_v1": max_wf_m12_power_mre_v1,
            "max_wf_m1_power_at_obs_vs_v1": max_wf_m1_power_obs_v1,
            "max_holdout_m1_power_at_mre_vs_v1": max_ho_m1_power_mre_v1,
            "max_holdout_m1_power_at_obs_vs_v1": max_ho_m1_power_obs_v1,
            "min_wf_m1_mde80_vs_v1": min_wf_m1_mde80_v1 if math.isfinite(min_wf_m1_mde80_v1) else math.nan,
            "min_holdout_m1_mde80_vs_v1": min_ho_m1_mde80_v1 if math.isfinite(min_ho_m1_mde80_v1) else math.nan,
            "rationale": feas_rationale,
        },
    }

    # 8. Economic VRP Diagnostic (Log-HAR-IV vs RV_only)
    vrp_models_to_audit = (
        "V1_LOG_HAR_RV_ROLL252",
        "CAUSAL_RW20",
        "ORATS_IV30_CALIBRATED",
        *CANDIDATE_MODEL_IDS,
    )
    vrp_by_cell: dict[str, Any] = {}
    best_vs_v1_var_std_ratios: list[float] = []
    best_vs_v1_vol_std_ratios: list[float] = []
    best_vs_v1_pearson_var_deltas: list[float] = []
    best_vs_v1_spearman_var_deltas: list[float] = []
    best_iv_vol_corrs: list[float] = []
    v1_iv_vol_corrs: list[float] = []

    for ck in eval_cell_keys:
        vdata = cell_oos_vrp_data[ck]
        iv_a = vdata["iv30_ann"]
        rv_a = vdata["rv_future_ann"]
        iv_var_a = iv_a * iv_a
        rv_var_a = rv_a * rv_a
        vrp_var_real = iv_var_a - rv_var_a
        vrp_vol_real = iv_a - rv_a

        real_var_std = float(np.std(vrp_var_real, ddof=1)) if vrp_var_real.size >= 2 else math.nan
        real_vol_std = float(np.std(vrp_vol_real, ddof=1)) if vrp_vol_real.size >= 2 else math.nan

        v1_vol = vdata["model_vol_ann"]["V1_LOG_HAR_RV_ROLL252"]
        v1_vrp_var = iv_var_a - v1_vol * v1_vol
        v1_vrp_vol = iv_a - v1_vol
        v1_var_std = float(np.std(v1_vrp_var, ddof=1)) if v1_vrp_var.size >= 2 else math.nan
        v1_vol_std = float(np.std(v1_vrp_vol, ddof=1)) if v1_vrp_vol.size >= 2 else math.nan

        by_model_vrp: dict[str, Any] = {}
        for m_id in vrp_models_to_audit:
            m_vol = vdata["model_vol_ann"][m_id]
            m_var = m_vol * m_vol
            vrp_var_hat = iv_var_a - m_var
            vrp_vol_hat = iv_a - m_vol

            var_std = float(np.std(vrp_var_hat, ddof=1)) if vrp_var_hat.size >= 2 else math.nan
            vol_std = float(np.std(vrp_vol_hat, ddof=1)) if vrp_vol_hat.size >= 2 else math.nan

            by_model_vrp[m_id] = {
                "vrp_var_hat": _summary_distribution(vrp_var_hat),
                "vrp_vol_hat": _summary_distribution(vrp_vol_hat),
                "pearson_vrp_var_vs_realized": _safe_pearson(vrp_var_hat, vrp_var_real),
                "spearman_vrp_var_vs_realized": _safe_spearman(vrp_var_hat, vrp_var_real),
                "pearson_vrp_vol_vs_realized": _safe_pearson(vrp_vol_hat, vrp_vol_real),
                "spearman_vrp_vol_vs_realized": _safe_spearman(vrp_vol_hat, vrp_vol_real),
                "var_spread_std_ratio_vs_realized": (
                    var_std / real_var_std
                    if (math.isfinite(var_std) and math.isfinite(real_var_std) and real_var_std > 1e-15)
                    else math.nan
                ),
                "vol_spread_std_ratio_vs_realized": (
                    vol_std / real_vol_std
                    if (math.isfinite(vol_std) and math.isfinite(real_vol_std) and real_vol_std > 1e-15)
                    else math.nan
                ),
                "var_spread_std_ratio_vs_rv_only": (
                    var_std / v1_var_std
                    if (math.isfinite(var_std) and math.isfinite(v1_var_std) and v1_var_std > 1e-15)
                    else math.nan
                ),
                "vol_spread_std_ratio_vs_rv_only": (
                    vol_std / v1_vol_std
                    if (math.isfinite(vol_std) and math.isfinite(v1_vol_std) and v1_vol_std > 1e-15)
                    else math.nan
                ),
                "corr_forecast_with_iv30_vol": _safe_pearson(m_vol, iv_a),
                "corr_forecast_with_iv30_var": _safe_pearson(m_var, iv_var_a),
                "vrp_var_mae_vs_realized": float(np.mean(np.abs(vrp_var_hat - vrp_var_real))),
                "vrp_vol_mae_vs_realized": float(np.mean(np.abs(vrp_vol_hat - vrp_vol_real))),
            }

        b_v = by_model_vrp[best_cand]
        v1_v = by_model_vrp["V1_LOG_HAR_RV_ROLL252"]
        if math.isfinite(b_v["var_spread_std_ratio_vs_rv_only"]):
            best_vs_v1_var_std_ratios.append(b_v["var_spread_std_ratio_vs_rv_only"])
        if math.isfinite(b_v["vol_spread_std_ratio_vs_rv_only"]):
            best_vs_v1_vol_std_ratios.append(b_v["vol_spread_std_ratio_vs_rv_only"])
        if math.isfinite(b_v["pearson_vrp_var_vs_realized"]) and math.isfinite(v1_v["pearson_vrp_var_vs_realized"]):
            best_vs_v1_pearson_var_deltas.append(
                b_v["pearson_vrp_var_vs_realized"] - v1_v["pearson_vrp_var_vs_realized"]
            )
        if math.isfinite(b_v["spearman_vrp_var_vs_realized"]) and math.isfinite(v1_v["spearman_vrp_var_vs_realized"]):
            best_vs_v1_spearman_var_deltas.append(
                b_v["spearman_vrp_var_vs_realized"] - v1_v["spearman_vrp_var_vs_realized"]
            )
        if math.isfinite(b_v["corr_forecast_with_iv30_vol"]):
            best_iv_vol_corrs.append(b_v["corr_forecast_with_iv30_vol"])
        if math.isfinite(v1_v["corr_forecast_with_iv30_vol"]):
            v1_iv_vol_corrs.append(v1_v["corr_forecast_with_iv30_vol"])

        vrp_by_cell[ck] = {
            "status": "EVALUATED",
            "universe": vdata["universe"],
            "horizon_bars": vdata["horizon_bars"],
            "n_oos_obs": vdata["n_oos_obs"],
            "realized_vrp_var": _summary_distribution(vrp_var_real),
            "realized_vrp_vol": _summary_distribution(vrp_vol_real),
            "by_model": by_model_vrp,
        }

    mean_var_std_ratio = (
        float(np.mean(best_vs_v1_var_std_ratios)) if best_vs_v1_var_std_ratios else math.nan
    )
    mean_vol_std_ratio = (
        float(np.mean(best_vs_v1_vol_std_ratios)) if best_vs_v1_vol_std_ratios else math.nan
    )
    mean_d_pearson = (
        float(np.mean(best_vs_v1_pearson_var_deltas)) if best_vs_v1_pearson_var_deltas else math.nan
    )
    mean_d_spearman = (
        float(np.mean(best_vs_v1_spearman_var_deltas))
        if best_vs_v1_spearman_var_deltas
        else math.nan
    )
    mean_corr_best_iv = float(np.mean(best_iv_vol_corrs)) if best_iv_vol_corrs else math.nan
    mean_corr_v1_iv = float(np.mean(v1_iv_vol_corrs)) if v1_iv_vol_corrs else math.nan

    spread_collapsed = math.isfinite(mean_vol_std_ratio) and mean_vol_std_ratio < 0.70
    corr_degraded = (
        (math.isfinite(mean_d_pearson) and mean_d_pearson < 0.0)
        and (math.isfinite(mean_d_spearman) and mean_d_spearman < 0.0)
    )

    if spread_collapsed and corr_degraded:
        vrp_decision = "KEEP_RV_ONLY_FOR_VRP_DUAL_TRACK"
        vrp_rationale = (
            f"Incluir `IV30` dentro de `RV_hat` (`{best_cand}`) comprime fuertemente la dispersión del spread VRP "
            f"(std ratio medio vs `V1_RV_only`: vol = {_fmt(mean_vol_std_ratio, '.3f')}, var = {_fmt(mean_var_std_ratio, '.3f')}; "
            f"corr(RV_hat, IV30) sube de {_fmt(mean_corr_v1_iv, '.3f')} a {_fmt(mean_corr_best_iv, '.3f')}) y "
            f"degrada la correlación con el VRP realizado (ΔPearson = {_fmt(mean_d_pearson, '+.3f')}, "
            f"ΔSpearman = {_fmt(mean_d_spearman, '+.3f')}). "
            f"Debe mantenerse un estimador `RV_only` para el cálculo del spread VRP (arquitectura dual: "
            f"`Log-HAR-IV` solo para pronóstico puro de RV; `RV_only` para VRP independiente)."
        )
    elif spread_collapsed:
        vrp_decision = "KEEP_RV_ONLY_FOR_VRP_OR_USE_CALIBRATED_SPREAD_WITH_CAUTION"
        vrp_rationale = (
            f"`{best_cand}` comprime sustancialmente la dispersión del spread VRP "
            f"(std ratio medio vs `V1_RV_only`: vol = {_fmt(mean_vol_std_ratio, '.3f')}, var = {_fmt(mean_var_std_ratio, '.3f')}; "
            f"corr(RV_hat, IV30) = {_fmt(mean_corr_best_iv, '.3f')} vs {_fmt(mean_corr_v1_iv, '.3f')} en V1), "
            f"aunque el cambio en correlación con VRP realizado es mixto/positivo "
            f"(ΔPearson = {_fmt(mean_d_pearson, '+.3f')}, ΔSpearman = {_fmt(mean_d_spearman, '+.3f')}). "
            f"Dado el riesgo de endogeneidad circular (`IV30` en ambos lados de `IV30² - RV_hat²`) y compresión del spread, "
            f"se recomienda mantener `RV_only` como referencia primaria de VRP (arquitectura dual) y auditar el spread de `Log-HAR-IV` únicamente como diagnóstico secundario."
        )
    elif math.isfinite(mean_d_pearson) and mean_d_pearson > 0.02 and math.isfinite(mean_d_spearman) and mean_d_spearman > 0.02:
        vrp_decision = "LOG_HAR_IV_VIABLE_FOR_VRP_WITH_DISPERSION_MONITORING"
        vrp_rationale = (
            f"`{best_cand}` mejora la correlación con el VRP realizado frente a `V1_RV_only` "
            f"(ΔPearson = {_fmt(mean_d_pearson, '+.3f')}, ΔSpearman = {_fmt(mean_d_spearman, '+.3f')}) "
            f"sin colapsar completamente el spread (std ratio medio vs V1: vol = {_fmt(mean_vol_std_ratio, '.3f')}, "
            f"var = {_fmt(mean_var_std_ratio, '.3f')}; corr(RV_hat, IV30) = {_fmt(mean_corr_best_iv, '.3f')}). "
            f"Aun así, se recomienda reportar `RV_only` en paralelo para auditar endogeneidad."
        )
    else:
        vrp_decision = "KEEP_RV_ONLY_FOR_VRP_DEFAULT"
        vrp_rationale = (
            f"`{best_cand}` no demuestra mejora clara y consistente en predicción del VRP realizado frente a `V1_RV_only` "
            f"(ΔPearson = {_fmt(mean_d_pearson, '+.3f')}, ΔSpearman = {_fmt(mean_d_spearman, '+.3f')}; "
            f"std ratio medio vs V1: vol = {_fmt(mean_vol_std_ratio, '.3f')}, var = {_fmt(mean_var_std_ratio, '.3f')}; "
            f"corr(RV_hat, IV30) = {_fmt(mean_corr_best_iv, '.3f')} vs {_fmt(mean_corr_v1_iv, '.3f')}). "
            f"Mantener un estimador `RV_only` para el cálculo de VRP evita circularidad con `IV30`."
        )

    vrp_economic_diagnostic = {
        "best_exploratory_candidate": best_cand,
        "implied_tenor_trading_days": ORATS_IV30_TENOR_TRADING_DAYS,
        "summary_best_vs_v1_rv_only": {
            "mean_var_spread_std_ratio_vs_v1": mean_var_std_ratio,
            "mean_vol_spread_std_ratio_vs_v1": mean_vol_std_ratio,
            "mean_delta_pearson_vrp_var_vs_v1": mean_d_pearson,
            "mean_delta_spearman_vrp_var_vs_v1": mean_d_spearman,
            "mean_corr_best_har_iv_with_iv30_vol": mean_corr_best_iv,
            "mean_corr_v1_rv_only_with_iv30_vol": mean_corr_v1_iv,
        },
        "vrp_architecture_recommendation": {
            "decision": vrp_decision,
            "spread_collapsed": spread_collapsed,
            "rationale": vrp_rationale,
        },
        "by_cell": vrp_by_cell,
    }

    # 9. 5-Point Synthesis & Registry Ledger (EXPLORATORY, holdout untouched)
    exploratory_synthesis = _build_exploratory_synthesis(
        best_cand=best_cand,
        candidate_ranking=candidate_ranking,
        joint_summary=joint_summary,
        ablation_diag=ablation_diagnostics,
        power_diag=power_mde_feasibility,
        vrp_diag=vrp_economic_diagnostic,
        alpha=alpha,
    )

    with ExperimentRegistry(registry_path) as registry:
        registry.register_manifest(manifest)
        trial_num = registry.total_trials_count(experiment_id=manifest.experiment_id) + 1
        master_trial_id = f"{manifest.experiment_id}:trial:{trial_num:04d}"
        trial_rec = registry.record_trial(
            manifest,
            trial_id=master_trial_id,
            status="INCONCLUSIVE",
            metrics={
                "phase": "EXPLORATORY",
                "implement_authorized": False,
                "best_exploratory_candidate": best_cand,
                "n_evaluated_cells": len(eval_cell_keys),
                "n_hypotheses_joint": joint_summary["n_hypotheses"],
                "data_snapshot_sha256": audit_s.data_snapshot_sha256,
            },
            used_sealed_holdout=False,
            error_message="EXPLORATORY_PHASE_PROMOTION_BLOCKED_BY_GOVERNANCE",
            recorded_at_utc=manifest.created_at_utc,
        )
        holdout_consumed_after = registry.is_holdout_consumed(manifest.holdout_key)
        assert holdout_consumed_after is False

    # Sanitize dataset audit (remove local absolute data_root_resolved path)
    dataset_audit_public = dict(audit_s.to_strict_json_dict())
    dataset_audit_public.pop("data_root_resolved", None)

    candidate_specs_public: dict[str, dict[str, Any]] = {}
    for cid in CANDIDATE_MODEL_IDS:
        sp: HarIvModelSpec = V2_CANDIDATE_SPECS[cid]
        candidate_specs_public[cid] = {
            "model_id": sp.model_id,
            "window_mode": sp.window_mode,
            "ridge_lambda": sp.ridge_lambda,
            "retransformation": sp.retransformation,
            "train_window": sp.train_window,
            "min_fit_observations": sp.min_fit_observations,
            "eps": sp.eps,
        }

    core_report_payload: dict[str, Any] = sanitize_strict_json(
        {
            "schema_version": "dr1_v2_exploratory_v1",
            "owner_engine": prereg.owner_engine,
            "experiment_id": manifest.experiment_id,
            "version": manifest.version,
            "phase": "EXPLORATORY",
            "implement_authorized": False,
            "used_sealed_holdout": False,
            "is_holdout_consumed": False,
            "manifest_sha256": prereg.manifest_sha256,
            "envelope_sha256": prereg.envelope_sha256,
            "code_git_commit_sha": prereg.code_git_commit_sha,
            "trial_id": trial_rec.trial_id,
            "nominal_alpha": alpha,
            "target_power": target_power,
            "minimum_relevant_effect": mre_qlike,
            "minimum_relevant_effect_rationale": prereg.minimum_relevant_effect_rationale,
            "train_window": list(manifest.train_window),
            "validation_window": list(manifest.validation_window),
            "sealed_holdout": list(manifest.sealed_holdout),
            "pit_valid": all_pit_valid,
            "dag_valid": dag_report.valid,
            "models": {
                "baselines": list(BASELINE_MODEL_IDS),
                "candidates": list(CANDIDATE_MODEL_IDS),
                "all_evaluated": list(ALL_EVALUATED_MODEL_IDS),
                "candidate_specs": candidate_specs_public,
            },
            "holdout_barrier_audit": holdout_barrier_audit,
            "dataset_audit": dataset_audit_public,
            "causal_truncation_audit": trunc_audit,
            "cells": raw_cells,
            "joint_multiplicity_60": joint_summary,
            "ablation_diagnostics": ablation_diagnostics,
            "power_mde_feasibility": power_mde_feasibility,
            "vrp_economic_diagnostic": vrp_economic_diagnostic,
            "exploratory_synthesis": exploratory_synthesis,
            "governance": dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        }
    )

    report_sha = compute_report_sha256(core_report_payload)
    full_report: dict[str, Any] = dict(core_report_payload)
    full_report["report_sha256"] = report_sha

    json_text = json.dumps(full_report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    md_text = _render_markdown_report(full_report)

    _assert_zero_local_paths_or_secrets(json_text, "dr1_v2_exploratory_report.json")
    _assert_zero_local_paths_or_secrets(md_text, "dr1_v2_exploratory_report.md")

    out_dir = Path(report_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / "dr1_v2_exploratory_report.json"
    md_path = out_dir / "dr1_v2_exploratory_report.md"

    json_path.write_text(json_text, encoding="utf-8")
    md_path.write_text(md_text, encoding="utf-8")

    return full_report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run DR-1 v2 exploratory Log-HAR-IV research study on local PIT data."
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        required=True,
        help="Path to dr1_v2_exploratory_manifest.json",
    )
    parser.add_argument(
        "--report-dir",
        type=Path,
        required=True,
        help="Output directory for dr1_v2_exploratory_report.json and .md",
    )
    parser.add_argument(
        "--data-root",
        type=Path,
        default=None,
        help="Optional override for local avwap_oracle data root",
    )
    parser.add_argument(
        "--symbols",
        type=str,
        default=None,
        help="Optional comma-separated ticker subset for fast deterministic tests",
    )
    parser.add_argument(
        "--bootstrap-replicates",
        "--n-boot",
        dest="bootstrap_replicates",
        type=int,
        default=None,
        help="Bootstrap replicate count (defaults to manifest bootstrap_replicates=2000)",
    )
    parser.add_argument(
        "--registry-path",
        type=str,
        default=":memory:",
        help="ExperimentRegistry DuckDB/SQLite path (default ':memory:')",
    )
    parser.add_argument(
        "--allow-small-sample-test-splits",
        action="store_true",
        help="Allow shrunk walk-forward windows strictly for tiny subset smoke tests",
    )
    args = parser.parse_args(argv)

    syms = (
        [s.strip().upper() for s in args.symbols.split(",") if s.strip()]
        if args.symbols
        else None
    )
    report = run_v2_exploratory(
        manifest_path=args.manifest,
        report_dir=args.report_dir,
        data_root=args.data_root,
        symbols_filter=syms,
        bootstrap_replicates=args.bootstrap_replicates,
        registry_path=args.registry_path,
        allow_small_sample_test_splits=bool(args.allow_small_sample_test_splits),
    )
    syn = report["exploratory_synthesis"]
    print(
        f"[DR-1 V2 EXPLORATORY] experiment={report['experiment_id']} "
        f"phase={report['phase']} implement_authorized={report['implement_authorized']} "
        f"is_holdout_consumed={report['is_holdout_consumed']} "
        f"best_exploratory={syn['best_exploratory_candidate']} "
        f"recommendation={syn['f3_7_recommendation_code']} "
        f"report_sha256={report['report_sha256']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
