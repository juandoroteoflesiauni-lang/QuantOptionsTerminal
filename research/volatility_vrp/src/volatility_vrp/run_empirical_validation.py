"""F3-5 Pre-Registered Confirmatory Empirical Validation Runner for DR-1 Volatility/VRP.

CLI usage:
    python -m volatility_vrp.run_empirical_validation \\
        --manifest research/volatility_vrp/manifests/dr1_empirical_v1_manifest.json \\
        --report-dir research/volatility_vrp/reports

Strictly enforces:
- Immutable DR-7 20-field ``ExperimentManifest`` + DR-1 envelope SHA-256 verification.
- Zero network calls, zero synthetic series fabrication, zero post-hoc parameter tuning
  (``search_budget_trials == 1``; frozen DR-1 core parameters ``trainWindow=252``,
  ``minFitObservations=60``, ``ridgeLambda=1e-4``, ``rwWindow=20``, Jensen correction).
- Sealed-holdout barrier (``max(loaded_date) < sealed_holdout_start`` in ``CONFIRMATORY``;
  ZERO bars from ``2026-05-28..2026-11-24`` enter computations or inspection).
- Exact prefix causality via ``causal_replay_and_truncation_test`` (``tol=0.0``,
  ``max_abs_diff == 0.0``, identical NaN mask, future perturbation) for BOTH
  ``evaluate_causal_har_forecast_series`` and ``compute_causal_volatility_cones_series``
  on representative symbols (SPY, mega-caps, ADRs, and >=2 delisted symbols).
- Whole-date cross-sectional aggregation per universe (``US_FULL``, ``US_INDEX``,
  ``ADR_DUAL``, plus honest ``DATA_UNAVAILABLE`` for ``BYMA_LITE``) across
  ``H in {2, 5, 10, 15}`` comparing ``LOG_HAR_RV``, ``CAUSAL_RW20``, and
  ``EXPANDING_MEAN_VAR`` (strictly causal expanding arithmetic mean of resolved ``RV``).
- Nested chronological purged & embargoed walk-forward splits (``resolve_dates = t + H``,
  ``embargo_bars = 15 >= H``, zero overlap), Patton (2011) QLIKE & variance MSE,
  Campbell-Thompson ``R^2_OOS`` (variance & log-variance), whole-date panel
  ``clark_west_nested_test``, HAC ``newey_west_se`` (``lag = max(H - 1, 1)``),
  ``whole_date_stationary_bootstrap`` (``B=2000``, ``horizon_floor=H``, ``seed=42``),
  ``synchronized_circular_shift_null`` (``min_shift=H``, ``B=2000``, ``seed=42``),
  strictly prospective Fold-0-train ``prospective_power_and_mde``, diagnostic-only
  CPCV/PBO (``is_chronological_simulation=False``, ``EXPERIMENT_ONLY_DIAGNOSTIC``),
  joint family-wide ``romano_wolf_stepdown_pvals``, ``hansen_spa_test``
  (``SPA_l / SPA_c / SPA_u`` on QLIKE & MSE), and 95% ``model_confidence_set``
  (``alpha=0.05``).
- Descriptive audit of Causal Volatility Cones (``H in {2, 5, 10, 15, 21, 60}``) and
  Real ORATS IV30 Variance Risk Premium (``H in {2, 5, 10, 15, 21}``) without
  synthetic IV fabrication.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import sys
from typing import Any, Literal, Mapping, Sequence

import numpy as np
from scipy.stats import rankdata

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    ClarkWestResult,
    DagVerificationResult,
    ExperimentManifest,
    ExperimentRegistry,
    FeatureRegistry,
    FeatureSpec,
    HansenSpaResult,
    HoldoutBarrierBreachError,
    ManifestValidationError,
    ModelConfidenceSetResult,
    ReproducibleDecision,
    causal_replay_and_truncation_test,
    clark_west_nested_test,
    compute_report_sha256,
    generate_cpcv_diagnostic_splits,
    generate_nested_walkforward_splits,
    hansen_spa_test,
    model_confidence_set,
    newey_west_se,
    pbo_cscv,
    propose_reproducible_decision,
    prospective_power_and_mde,
    qlike_loss,
    romano_wolf_stepdown_pvals,
    sanitize_strict_json,
    synchronized_circular_shift_null,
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
    CONE_HORIZONS,
    TRADING_DAYS_PER_YEAR,
    VOLATILITY_CONTEXT_GOVERNANCE_META,
    VOLATILITY_EXPERIMENTAL_GOVERNANCE_META,
    CausalVolatilityConesSnapshotPy,
    HarForecastResultPy,
    VolatilityUniverse,
    compute_causal_volatility_cones_series,
    compute_daily_ohlc_variance_series,
    evaluate_causal_har_forecast_series,
    evaluate_vrp_alignment,
)
from volatility_vrp.pipeline import PipelineResolution, VolatilityAssetSeries

# Scale daily variances by 1e4 (pct^2 units, Patton 2011 / Corsi 2009) strictly for
# scale-invariant MSE hypothesis tests (SPA, MCS, NW, RW, var-space CW) so daily MSE
# differentials (~1e-8..1e-10 in decimal^4) never underflow validation_harness's
# 1e-12 / 1e-24 degenerate-variance guards. Raw daily variance_mse is always reported verbatim.
VAR_TEST_SCALE = 1e4
MSE_TEST_SCALE = VAR_TEST_SCALE * VAR_TEST_SCALE  # 1e8

MODEL_NAMES_3: tuple[str, str, str] = ("LOG_HAR_RV", "CAUSAL_RW20", "EXPANDING_MEAN_VAR")
REGIME_ORDER: tuple[str, ...] = ("LOW_VOL", "NORMAL", "ELEVATED", "STRESS", "UNKNOWN")


def _verify_dr1_empirical_dag() -> DagVerificationResult:
    """Verify the DR-1 empirical feature graph via Kahn O(|V|+|E|) topological sort."""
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
            feature_id="f4a_causal_vol_cones",
            version="1.0.0",
            family="F4A_REALIZED_VOLATILITY",
            upstream_feature_ids=("f4a_parkinson_rv20",),
            regime_tag="CONTEXT_ONLY",
            execution_authorized=False,
        )
    )
    reg.register(
        FeatureSpec(
            feature_id="dm_log_har_rv_vrp_dr1",
            version="1.0.0",
            family="DOWNSTREAM_MODEL",
            upstream_feature_ids=(
                "gk_with_overnight_var_1d",
                "gk_with_overnight_var_5d",
                "gk_with_overnight_var_22d",
                "f4a_parkinson_rv20",
                "f4a_causal_vol_cones",
                "f4b_iv30_term_slope",
            ),
            regime_tag="EXPERIMENT_ONLY",
            execution_authorized=False,
        )
    )
    return verify_feature_dag(reg)


def _perturb_future_bars(bars: Sequence[Mapping[str, Any]], cut: int) -> list[dict[str, Any]]:
    """Perturb all OHLCV and IV30 entries at ``idx >= cut`` to test strict prefix causality."""
    out: list[dict[str, Any]] = []
    for idx, b in enumerate(bars):
        row = dict(b)
        if idx >= cut:
            row["open"] = float(row["open"]) * 3.25
            row["high"] = float(row["high"]) * 3.85
            row["low"] = float(row["low"]) * 2.55
            row["close"] = float(row["close"]) * 3.40
            row["volume"] = float(row["volume"]) * 9.0 + 25_000.0
            if row.get("iv30") is not None:
                row["iv30"] = float(row["iv30"]) * 2.35
        out.append(row)
    return out


def _compute_causal_expanding_mean_var_series(
    bars: Sequence[Mapping[str, Any]],
    *,
    horizon_bars: int,
    eps: float = 1e-10,
) -> tuple[float, ...]:
    """Strictly causal expanding arithmetic mean of resolved ``RV_{s,H}`` (``s <= t - H``).

    At bar ``t``, the most recent fully resolved forward H-bar realized variance is
    ``RV_{t - H, H} = mean(cc_squared_return[t - H + 1 .. t])``, which uses ONLY bars
    at or before ``t``. Returns ``math.nan`` until at least one resolved ``RV`` exists.
    """
    n = len(bars)
    if n == 0:
        return ()
    daily = compute_daily_ohlc_variance_series(bars)
    out: list[float] = []
    rv_sum = 0.0
    rv_cnt = 0
    for t in range(n):
        s_new = t - horizon_bars
        if s_new >= 0:
            fut_cc = [daily[u].cc_squared_return for u in range(s_new + 1, t + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in fut_cc):
                rv_s = max(eps, sum(fut_cc) / float(horizon_bars))
                rv_sum += rv_s
                rv_cnt += 1
        out.append(max(eps, rv_sum / float(rv_cnt)) if rv_cnt >= 1 else math.nan)
    return tuple(out)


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
    """Whole-date cross-sectional panel Clark-West (2007) test via ``clark_west_nested_test``.

    Computes pointwise ``f_{i,t} = e1^2 - (e2^2 - (p1 - p2)^2)`` per asset-date,
    averages cross-sectionally per unique OOS date ``f_bar_t``, and passes ``f_bar_t``
    through ``validation_harness.clark_west_nested_test`` with ``max_lag`` using the exact
    algebraic identity ``e1_d^2 - (e2_d^2 - 0) == f_bar_t`` so HAC lags operate strictly
    on chronological dates without panel-flattening inflation.
    """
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
            "reason": "DEGENERATE_ZERO_VARIANCE",
        }

    res: HansenSpaResult = hansen_spa_test(
        series_2d,
        n_boot=n_boot,
        horizon_floor=horizon_floor,
        seed=seed,
        center_mode="consistent",
    )
    return {
        "evaluated": True,
        "t_stat": res.t_stat,
        "p_consistent": res.p_consistent,
        "p_lower": res.p_lower,
        "p_upper": res.p_upper,
        "best_model_idx": res.best_model_idx,
        "effective_block_len": res.effective_block_len,
        "n_boot": res.n_boot,
    }


def _bootstrap_ci_95(
    daily_series: np.ndarray,
    boot_indices: np.ndarray,
) -> tuple[float, float, float]:
    """Compute whole-date stationary bootstrap SE and 95% percentile CI."""
    boot_means = np.mean(daily_series[boot_indices], axis=1)
    se_boot = float(np.std(boot_means, ddof=1)) if boot_means.size >= 2 else math.nan
    q_lo, q_hi = np.quantile(boot_means, [0.025, 0.975])
    return se_boot, float(q_lo), float(q_hi)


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
            "p25": math.nan,
            "median": math.nan,
            "p75": math.nan,
            "p_gt_zero": math.nan,
        }
    q25, q50, q75 = np.quantile(finite, [0.25, 0.50, 0.75])
    return {
        "n": int(finite.size),
        "mean": float(np.mean(finite)),
        "std": float(np.std(finite, ddof=1)) if finite.size >= 2 else math.nan,
        "p25": float(q25),
        "median": float(q50),
        "p75": float(q75),
        "p_gt_zero": float(np.mean(finite > 0.0)),
    }


def _select_representative_truncation_assets(
    dataset: LoadedVolatilityDataset,
) -> list[tuple[VolatilityUniverse, VolatilityAssetSeries, bool]]:
    """Select SPY, mega-caps, ADRs, and >=2 delisted symbols (e.g. SIVB, TWTR, ATVI)."""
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
        "AAPL",
        "NVDA",
        "MSFT",
        "META",
        "MELI",
        "GGAL",
        "TSM",
        "SIVB",
        "TWTR",
        "ATVI",
    )
    for sym in priority:
        if sym in by_sym and len(by_sym[sym][1].bars) >= 95:
            uni, asset = by_sym[sym]
            is_del = dataset.symbol_metadata[sym].is_delisted
            selected.append((uni, asset, is_del))
            seen.add(sym)

    # Guarantee at least one active symbol per available universe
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

    # Guarantee >= 2 delisted symbols if available in dataset
    delisted_selected = sum(1 for _, _, is_d in selected if is_d)
    if delisted_selected < 2:
        for sym in dataset.audit_summary.delisted_symbols:
            if sym in by_sym and sym not in seen and len(by_sym[sym][1].bars) >= 95:
                uni, asset = by_sym[sym]
                selected.append((uni, asset, True))
                seen.add(sym)
                delisted_selected += 1
                if delisted_selected >= 2:
                    break

    if not selected:
        for uni, assets in dataset.assets_by_universe.items():
            for a in assets[:3]:
                if a.symbol not in seen and len(a.bars) >= 40:
                    selected.append((uni, a, dataset.symbol_metadata[a.symbol].is_delisted))
                    seen.add(a.symbol)
    return selected


def _run_causal_truncation_audit(
    dataset: LoadedVolatilityDataset,
    *,
    train_window: int,
    expanding_window: bool,
    min_fit_observations: int,
    ridge_lambda: float,
    eps: float,
    rw_window: int,
    cone_horizons: tuple[int, ...],
    cone_lookback: int,
    cone_min_obs: int,
    max_h: int,
) -> dict[str, Any]:
    """Run exact ``tol=0.0`` causal truncation & future-perturbation audit for HAR + Cones."""
    trunc_candidates = _select_representative_truncation_assets(dataset)
    details: dict[str, dict[str, Any]] = {}
    max_diff_har = 0.0
    max_diff_cones = 0.0
    all_passed = True
    delisted_checked: list[str] = []

    for uni_t, asset_t, is_delisted_t in trunc_candidates:
        bars_t = asset_t.bars
        n_b = len(bars_t)
        first_active = 22 + 5 + min_fit_observations
        raw_cuts = {
            min(max(1, 25), n_b - 1),
            min(max(1, first_active), n_b - 1),
            min(max(1, n_b // 2), n_b - 1),
            min(max(1, n_b - max_h - 1), n_b - 1),
        }
        if n_b > train_window + 35:
            raw_cuts.add(min(train_window + 30, n_b - 1))
        cuts = sorted(raw_cuts)

        def _har_and_bench_fn(
            prefix_bars: Sequence[Mapping[str, Any]],
            _uni: VolatilityUniverse = uni_t,
        ) -> np.ndarray:
            f_seq = evaluate_causal_har_forecast_series(
                prefix_bars,
                universe=_uni,
                horizon_bars=5,
                train_window=train_window,
                expanding_window=expanding_window,
                min_fit_observations=min_fit_observations,
                ridge_lambda=ridge_lambda,
                eps=eps,
                rw_window=rw_window,
            )
            exp_seq = _compute_causal_expanding_mean_var_series(
                prefix_bars,
                horizon_bars=5,
                eps=eps,
            )
            return np.asarray(
                [
                    [
                        f.forecast_daily_variance,
                        f.rw_baseline_daily_variance,
                        f.const_null_daily_variance,
                        ev,
                    ]
                    for f, ev in zip(f_seq, exp_seq)
                ],
                dtype=np.float64,
            )

        def _cones_fn(
            prefix_bars: Sequence[Mapping[str, Any]],
            _uni: VolatilityUniverse = uni_t,
        ) -> np.ndarray:
            snaps = compute_causal_volatility_cones_series(
                prefix_bars,
                universe=_uni,
                horizons=cone_horizons,
                lookback_obs=cone_lookback,
                min_cone_obs=cone_min_obs,
            )
            rows = []
            for snap in snaps:
                row_v: list[float] = []
                for hc in snap.horizons:
                    row_v.extend(
                        [
                            hc.current_vol_ann,
                            hc.p10_vol_ann,
                            hc.p25_vol_ann,
                            hc.p50_vol_ann,
                            hc.p75_vol_ann,
                            hc.p90_vol_ann,
                            hc.percentile_rank01,
                        ]
                    )
                rows.append(row_v)
            return np.asarray(rows, dtype=np.float64)

        har_res = causal_replay_and_truncation_test(
            _har_and_bench_fn,
            bars_t,
            cuts,
            tol=0.0,
            perturb_future_fn=_perturb_future_bars,
        )
        cones_res = causal_replay_and_truncation_test(
            _cones_fn,
            bars_t,
            cuts,
            tol=0.0,
            perturb_future_fn=_perturb_future_bars,
        )

        sym_ok = (
            har_res.passed
            and har_res.nan_mask_identical
            and cones_res.passed
            and cones_res.nan_mask_identical
        )
        all_passed = all_passed and sym_ok
        max_diff_har = max(max_diff_har, har_res.max_abs_diff)
        max_diff_cones = max(max_diff_cones, cones_res.max_abs_diff)
        if is_delisted_t:
            delisted_checked.append(asset_t.symbol)

        details[asset_t.symbol] = {
            "primary_universe": uni_t,
            "universes": list(dataset.symbol_metadata[asset_t.symbol].universes),
            "is_delisted": is_delisted_t,
            "bars_checked": n_b,
            "cuts_tested": cuts,
            "har_passed": har_res.passed,
            "har_nan_mask_identical": har_res.nan_mask_identical,
            "har_max_abs_diff": har_res.max_abs_diff,
            "cones_passed": cones_res.passed,
            "cones_nan_mask_identical": cones_res.nan_mask_identical,
            "cones_max_abs_diff": cones_res.max_abs_diff,
            "passed": sym_ok,
        }

    return {
        "all_passed": all_passed,
        "tol": 0.0,
        "max_abs_diff": max(max_diff_har, max_diff_cones),
        "har_max_abs_diff": max_diff_har,
        "cones_max_abs_diff": max_diff_cones,
        "n_symbols_checked": len(details),
        "delisted_symbols_checked": sorted(delisted_checked),
        "symbols_checked": details,
    }


def _map_decision_to_resolution(verdict: str) -> PipelineResolution:
    if verdict == "IMPLEMENT_CANDIDATE":
        return "PROMOTE_TO_PAPER"
    if verdict in ("BLOCKED_UNDERPOWERED", "INCONCLUSIVE"):
        return "INSUFFICIENT_EVIDENCE"
    if verdict in ("REJECT", "CONTEXT_ONLY"):
        return "KEEP_BASELINE"
    return "BLOCKED_GOVERNANCE"


def _map_decision_to_trial_status(
    verdict: str,
) -> Literal["PASSED", "FAILED", "INCONCLUSIVE", "BLOCKED"]:
    if verdict == "IMPLEMENT_CANDIDATE":
        return "PASSED"
    if verdict in ("REJECT", "CONTEXT_ONLY"):
        return "FAILED"
    if verdict == "INCONCLUSIVE":
        return "INCONCLUSIVE"
    return "BLOCKED"


def _build_cell_manifest(
    base: ExperimentManifest,
    *,
    universe: str,
    horizon_bars: int,
) -> ExperimentManifest:
    return ExperimentManifest(
        experiment_id=f"{base.experiment_id}:{universe.lower()}:h{horizon_bars}",
        version=base.version,
        created_at_utc=base.created_at_utc,
        author=base.author,
        hypothesis=base.hypothesis,
        phase=base.phase,
        universe_id=universe,
        universe_selection_mode=base.universe_selection_mode,
        feature_ids=base.feature_ids,
        target_definition=base.target_definition,
        horizon_bars=horizon_bars,
        train_window=base.train_window,
        validation_window=base.validation_window,
        sealed_holdout=base.sealed_holdout,
        split_scheme=base.split_scheme,
        primary_metric=base.primary_metric,
        secondary_metrics=base.secondary_metrics,
        multiple_testing_control=base.multiple_testing_control,
        decision_thresholds=dict(base.decision_thresholds),
        random_seed=base.random_seed,
    )


def _unavailable_cell_payload(
    *,
    universe: VolatilityUniverse,
    horizon_bars: int,
    mre_qlike: float,
    cell_manifest: ExperimentManifest,
) -> dict[str, Any]:
    return {
        "hypothesis_key": f"{universe}:H{horizon_bars}",
        "universe": universe,
        "horizon_bars": horizon_bars,
        "candidate_model_id": f"dr1_log_har_rv_h{horizon_bars}",
        "status": "DATA_UNAVAILABLE",
        "mre_qlike": mre_qlike,
        "resolution": "INSUFFICIENT_EVIDENCE",
        "decision": "INCONCLUSIVE",
        "implement_authorized": False,
        "decision_reasons": [
            "DATA_UNAVAILABLE_ON_LOCAL_DISK",
            "ZERO_SYNTHETIC_FABRICATION_POLICY",
        ],
        "decision_sha256": compute_report_sha256(
            {
                "experiment_id": cell_manifest.experiment_id,
                "universe": universe,
                "horizon_bars": horizon_bars,
                "status": "DATA_UNAVAILABLE",
                "resolution": "INSUFFICIENT_EVIDENCE",
            }
        ),
        "n_symbols": 0,
        "n_folds": 0,
        "n_oos_observations": 0,
        "n_oos_dates": 0,
        "zero_label_overlap": True,
    }


def _compute_cones_descriptive_audit(
    dataset: LoadedVolatilityDataset,
    *,
    universes: Sequence[VolatilityUniverse],
    cached_cones: Mapping[tuple[str, str], tuple[CausalVolatilityConesSnapshotPy, ...]],
    cached_daily_cc: Mapping[str, np.ndarray],
    cone_horizons: tuple[int, ...],
    eps: float,
) -> dict[str, Any]:
    """Descriptive-only audit of causal volatility cones (empirical coverage & regime shares)."""
    sqrt_252 = math.sqrt(float(TRADING_DAYS_PER_YEAR))
    by_universe: dict[str, Any] = {}

    for uni in universes:
        assets = dataset.assets_by_universe.get(uni, ())
        if len(assets) == 0:
            by_universe[uni] = {
                "status": "DATA_UNAVAILABLE",
                "n_symbols": 0,
                "governance": dict(VOLATILITY_CONTEXT_GOVERNANCE_META),
            }
            continue

        uni_cache_key = "BYMA_LITE" if uni == "BYMA_LITE" else "US_EQ"
        horizons_out: dict[str, Any] = {}

        for h_idx, h in enumerate(cone_horizons):
            status_counts: dict[str, int] = {
                "VALID": 0,
                "DEGRADED": 0,
                "INSUFFICIENT_HISTORY": 0,
                "ABSTAIN": 0,
            }
            regime_counts: dict[str, int] = {r: 0 for r in REGIME_ORDER}

            cur_le_p10 = 0
            cur_le_p25 = 0
            cur_le_p50 = 0
            cur_le_p75 = 0
            cur_le_p90 = 0
            cur_in_p10_p90 = 0
            cur_in_p25_p75 = 0

            fwd_n = 0
            fwd_le_p10 = 0
            fwd_le_p25 = 0
            fwd_le_p50 = 0
            fwd_le_p75 = 0
            fwd_le_p90 = 0
            fwd_in_p10_p90 = 0
            fwd_in_p25_p75 = 0

            cur_vols: list[float] = []
            p50_vols: list[float] = []
            ranks: list[float] = []

            for asset in assets:
                snaps = cached_cones[(asset.symbol, uni_cache_key)]
                cc_arr = cached_daily_cc[asset.symbol]
                n_b = len(snaps)
                for t in range(n_b):
                    hc = snaps[t].horizons[h_idx]
                    status_counts[hc.status] = status_counts.get(hc.status, 0) + 1
                    if hc.status != "VALID":
                        continue
                    regime_counts[hc.regime] = regime_counts.get(hc.regime, 0) + 1
                    cv = hc.current_vol_ann
                    if math.isfinite(cv):
                        cur_vols.append(cv)
                        p50_vols.append(hc.p50_vol_ann)
                        ranks.append(hc.percentile_rank01)
                        if cv <= hc.p10_vol_ann:
                            cur_le_p10 += 1
                        if cv <= hc.p25_vol_ann:
                            cur_le_p25 += 1
                        if cv <= hc.p50_vol_ann:
                            cur_le_p50 += 1
                        if cv <= hc.p75_vol_ann:
                            cur_le_p75 += 1
                        if cv <= hc.p90_vol_ann:
                            cur_le_p90 += 1
                        if hc.p10_vol_ann <= cv <= hc.p90_vol_ann:
                            cur_in_p10_p90 += 1
                        if hc.p25_vol_ann <= cv <= hc.p75_vol_ann:
                            cur_in_p25_p75 += 1

                    # Strictly pre-holdout forward realized H-bar vol (t + H < n_b)
                    if t + h < n_b:
                        fut_sl = cc_arr[t + 1 : t + h + 1]
                        if np.all(np.isfinite(fut_sl)) and np.all(fut_sl >= 0.0):
                            fwd_vol = math.sqrt(max(eps, float(np.mean(fut_sl)))) * sqrt_252
                            fwd_n += 1
                            if fwd_vol <= hc.p10_vol_ann:
                                fwd_le_p10 += 1
                            if fwd_vol <= hc.p25_vol_ann:
                                fwd_le_p25 += 1
                            if fwd_vol <= hc.p50_vol_ann:
                                fwd_le_p50 += 1
                            if fwd_vol <= hc.p75_vol_ann:
                                fwd_le_p75 += 1
                            if fwd_vol <= hc.p90_vol_ann:
                                fwd_le_p90 += 1
                            if hc.p10_vol_ann <= fwd_vol <= hc.p90_vol_ann:
                                fwd_in_p10_p90 += 1
                            if hc.p25_vol_ann <= fwd_vol <= hc.p75_vol_ann:
                                fwd_in_p25_p75 += 1

            n_valid = status_counts["VALID"]
            n_cur = len(cur_vols)
            horizons_out[f"H{h}"] = {
                "horizon_bars": h,
                "status_counts": status_counts,
                "n_valid": n_valid,
                "mean_current_vol_ann": float(np.mean(cur_vols)) if n_cur > 0 else math.nan,
                "median_current_vol_ann": float(np.median(cur_vols)) if n_cur > 0 else math.nan,
                "mean_p50_vol_ann": float(np.mean(p50_vols)) if n_cur > 0 else math.nan,
                "mean_percentile_rank01": float(np.mean(ranks)) if n_cur > 0 else math.nan,
                "contemporaneous_quantile_coverage": {
                    "n_obs": n_cur,
                    "le_p10": (float(cur_le_p10) / float(n_cur)) if n_cur > 0 else math.nan,
                    "le_p25": (float(cur_le_p25) / float(n_cur)) if n_cur > 0 else math.nan,
                    "le_p50": (float(cur_le_p50) / float(n_cur)) if n_cur > 0 else math.nan,
                    "le_p75": (float(cur_le_p75) / float(n_cur)) if n_cur > 0 else math.nan,
                    "le_p90": (float(cur_le_p90) / float(n_cur)) if n_cur > 0 else math.nan,
                    "in_p10_p90_nominal_80pct": (
                        (float(cur_in_p10_p90) / float(n_cur)) if n_cur > 0 else math.nan
                    ),
                    "in_p25_p75_nominal_50pct": (
                        (float(cur_in_p25_p75) / float(n_cur)) if n_cur > 0 else math.nan
                    ),
                },
                "forward_realized_vol_coverage": {
                    "n_obs": fwd_n,
                    "le_p10": (float(fwd_le_p10) / float(fwd_n)) if fwd_n > 0 else math.nan,
                    "le_p25": (float(fwd_le_p25) / float(fwd_n)) if fwd_n > 0 else math.nan,
                    "le_p50": (float(fwd_le_p50) / float(fwd_n)) if fwd_n > 0 else math.nan,
                    "le_p75": (float(fwd_le_p75) / float(fwd_n)) if fwd_n > 0 else math.nan,
                    "le_p90": (float(fwd_le_p90) / float(fwd_n)) if fwd_n > 0 else math.nan,
                    "in_p10_p90_nominal_80pct": (
                        (float(fwd_in_p10_p90) / float(fwd_n)) if fwd_n > 0 else math.nan
                    ),
                    "in_p25_p75_nominal_50pct": (
                        (float(fwd_in_p25_p75) / float(fwd_n)) if fwd_n > 0 else math.nan
                    ),
                },
                "regime_counts": regime_counts,
                "regime_shares": {
                    r: (float(regime_counts[r]) / float(n_valid)) if n_valid > 0 else math.nan
                    for r in REGIME_ORDER
                },
            }

        by_universe[uni] = {
            "status": "EVALUATED",
            "n_symbols": len(assets),
            "governance": dict(VOLATILITY_CONTEXT_GOVERNANCE_META),
            "horizons": horizons_out,
        }

    return {
        "usage": "DESCRIPTIVE_CONTEXT_ONLY",
        "governance": dict(VOLATILITY_CONTEXT_GOVERNANCE_META),
        "cone_horizons": list(cone_horizons),
        "by_universe": by_universe,
    }


def _compute_vrp_descriptive_audit(
    dataset: LoadedVolatilityDataset,
    *,
    universes: Sequence[VolatilityUniverse],
    har_horizons: tuple[int, ...],
    oos_vrp_records: Mapping[tuple[VolatilityUniverse, int], list[dict[str, Any]]],
    oos_dates_by_uni: Mapping[VolatilityUniverse, set[str]],
    cached_cones: Mapping[tuple[str, str], tuple[CausalVolatilityConesSnapshotPy, ...]],
    cached_daily_cc: Mapping[str, np.ndarray],
    cone_horizons: tuple[int, ...],
    eps: float,
) -> dict[str, Any]:
    """Descriptive audit of real ORATS IV30 VRP across ``H in {2,5,10,15}`` and ``H=21``."""
    audit = dataset.audit_summary
    if not audit.iv30_available:
        return {
            "status": "VRP_DATA_UNAVAILABLE",
            "iv30_source": audit.iv30_source,
            "reason": "NO_VALID_LOCAL_ORATS_IV30_ON_DISK",
            "governance": dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
            "by_universe": {},
        }

    sqrt_252 = math.sqrt(float(TRADING_DAYS_PER_YEAR))
    h21_cone_idx = cone_horizons.index(21) if 21 in cone_horizons else None
    by_universe: dict[str, Any] = {}

    for uni in universes:
        assets = dataset.assets_by_universe.get(uni, ())
        if uni == "BYMA_LITE":
            by_universe[uni] = {
                "status": "NOT_SUPPORTED" if len(assets) > 0 else "DATA_UNAVAILABLE",
                "reason": "BYMA_LITE_NO_IV_SURFACE",
                "n_symbols": len(assets),
            }
            continue
        if len(assets) == 0:
            by_universe[uni] = {"status": "DATA_UNAVAILABLE", "n_symbols": 0}
            continue

        uni_cov = audit.iv30_coverage_by_universe.get(uni)
        if uni_cov is None or uni_cov.iv30_valid_sessions == 0:
            by_universe[uni] = {
                "status": "VRP_DATA_UNAVAILABLE",
                "n_symbols": len(assets),
            }
            continue

        horizons_out: dict[str, Any] = {}

        # 1. OOS train_val dates for HAR horizons H in {2, 5, 10, 15}
        for h in har_horizons:
            recs = oos_vrp_records.get((uni, h), [])
            status_counts: dict[str, int] = {
                "VALID": 0,
                "DEGRADED": 0,
                "ABSTAIN": 0,
                "NOT_SUPPORTED": 0,
            }
            vrp_vol_list: list[float] = []
            vrp_var_list: list[float] = []
            vrp_ratio_list: list[float] = []
            tenor_mm_list: list[float] = []
            iv_list: list[float] = []
            har_vol_list: list[float] = []
            rw_vol_list: list[float] = []
            rv_vol_list: list[float] = []
            vrp_var_rw_list: list[float] = []
            realized_var_spread_list: list[float] = []

            for rec in recs:
                iv_raw = rec["iv30"]
                tenor_raw = (
                    rec["iv30_tenor_trading_days"]
                    if rec["iv30_tenor_trading_days"] is not None
                    else ORATS_IV30_TENOR_TRADING_DAYS
                )
                vrp_res = evaluate_vrp_alignment(
                    as_of_utc_sec=rec["timestamp_utc_sec"],
                    universe=uni,
                    horizon_bars=h,
                    implied_vol_ann=iv_raw,
                    implied_tenor_trading_days=tenor_raw,
                    forecast_vol_ann=rec["har_vol_ann"],
                )
                status_counts[vrp_res.status] = status_counts.get(vrp_res.status, 0) + 1
                if vrp_res.status not in ("VALID", "DEGRADED"):
                    continue
                iv_f = vrp_res.implied_vol_ann
                har_v = vrp_res.forecast_vol_ann
                rw_v = float(rec["rw_vol_ann"])
                rv_v = float(rec["realized_vol_ann"])

                vrp_vol_list.append(vrp_res.vrp_vol_spread)
                vrp_var_list.append(vrp_res.vrp_variance_spread)
                vrp_ratio_list.append(vrp_res.vrp_ratio)
                tenor_mm_list.append(vrp_res.tenor_mismatch_trading_days)
                iv_list.append(iv_f)
                har_vol_list.append(har_v)
                rw_vol_list.append(rw_v)
                rv_vol_list.append(rv_v)
                vrp_var_rw_list.append(iv_f * iv_f - rw_v * rw_v)
                realized_var_spread_list.append(iv_f * iv_f - rv_v * rv_v)

            n_tot = len(recs)
            n_val = len(vrp_vol_list)
            iv_arr = np.asarray(iv_list, dtype=np.float64)
            har_arr = np.asarray(har_vol_list, dtype=np.float64)
            rw_arr = np.asarray(rw_vol_list, dtype=np.float64)
            rv_arr = np.asarray(rv_vol_list, dtype=np.float64)
            vrp_var_har_arr = np.asarray(vrp_var_list, dtype=np.float64)
            vrp_var_rw_arr = np.asarray(vrp_var_rw_list, dtype=np.float64)
            realized_spr_arr = np.asarray(realized_var_spread_list, dtype=np.float64)

            horizons_out[f"H{h}"] = {
                "horizon_bars": h,
                "forecast_source": "LOG_HAR_RV",
                "implied_tenor_trading_days": ORATS_IV30_TENOR_TRADING_DAYS,
                "n_oos_obs": n_tot,
                "n_iv30_aligned": n_val,
                "iv30_oos_coverage_ratio": (float(n_val) / float(n_tot)) if n_tot > 0 else math.nan,
                "status_counts": status_counts,
                "mean_tenor_mismatch_trading_days": (
                    float(np.mean(tenor_mm_list)) if n_val > 0 else math.nan
                ),
                "vrp_vol_spread": _summary_distribution(np.asarray(vrp_vol_list, dtype=np.float64)),
                "vrp_variance_spread": _summary_distribution(vrp_var_har_arr),
                "vrp_ratio": _summary_distribution(np.asarray(vrp_ratio_list, dtype=np.float64)),
                "realized_iv30_minus_rv_vol": _summary_distribution(iv_arr - rv_arr),
                "realized_vrp_variance_spread": _summary_distribution(realized_spr_arr),
                "forecast_error_comparison_vol": {
                    "mae_iv30_vs_rv_future": (
                        float(np.mean(np.abs(iv_arr - rv_arr))) if n_val > 0 else math.nan
                    ),
                    "mae_har_vs_rv_future": (
                        float(np.mean(np.abs(har_arr - rv_arr))) if n_val > 0 else math.nan
                    ),
                    "mae_rw20_vs_rv_future": (
                        float(np.mean(np.abs(rw_arr - rv_arr))) if n_val > 0 else math.nan
                    ),
                    "rmse_iv30_vs_rv_future": (
                        float(math.sqrt(np.mean((iv_arr - rv_arr) ** 2))) if n_val > 0 else math.nan
                    ),
                    "rmse_har_vs_rv_future": (
                        float(math.sqrt(np.mean((har_arr - rv_arr) ** 2))) if n_val > 0 else math.nan
                    ),
                    "rmse_rw20_vs_rv_future": (
                        float(math.sqrt(np.mean((rw_arr - rv_arr) ** 2))) if n_val > 0 else math.nan
                    ),
                },
                "vrp_realized_spread_correlation": {
                    "pearson_vrp_har_vs_realized": _safe_pearson(vrp_var_har_arr, realized_spr_arr),
                    "spearman_vrp_har_vs_realized": _safe_spearman(vrp_var_har_arr, realized_spr_arr),
                    "pearson_vrp_rw20_vs_realized": _safe_pearson(vrp_var_rw_arr, realized_spr_arr),
                    "spearman_vrp_rw20_vs_realized": _safe_spearman(vrp_var_rw_arr, realized_spr_arr),
                },
            }

        # 2. Matched-tenor H = 21 audit (implied_tenor_trading_days = 21.0 -> mismatch = 0 -> VALID)
        if h21_cone_idx is not None:
            uni_oos_dates = oos_dates_by_uni.get(uni, set())
            st21: dict[str, int] = {"VALID": 0, "DEGRADED": 0, "ABSTAIN": 0, "NOT_SUPPORTED": 0}
            v_vol21: list[float] = []
            v_var21: list[float] = []
            v_rat21: list[float] = []
            mm21: list[float] = []
            iv21: list[float] = []
            c21_vol: list[float] = []
            rv21_vol: list[float] = []
            real_spr21: list[float] = []
            n21_total = 0

            for asset in assets:
                snaps = cached_cones[(asset.symbol, "US_EQ")]
                cc_arr = cached_daily_cc[asset.symbol]
                n_b = len(asset.bars)
                for t in range(n_b - 21):
                    td = str(asset.bars[t]["trade_date"])
                    if uni_oos_dates and td not in uni_oos_dates:
                        continue
                    hc21 = snaps[t].horizons[h21_cone_idx]
                    if hc21.status != "VALID" or not math.isfinite(hc21.current_vol_ann):
                        continue
                    fut_sl = cc_arr[t + 1 : t + 22]
                    if not (np.all(np.isfinite(fut_sl)) and np.all(fut_sl >= 0.0)):
                        continue
                    n21_total += 1
                    rv21_v = math.sqrt(max(eps, float(np.mean(fut_sl)))) * sqrt_252
                    iv_raw = asset.bars[t].get("iv30")
                    tenor_raw = (
                        asset.bars[t].get("iv30_tenor_trading_days")
                        if asset.bars[t].get("iv30_tenor_trading_days") is not None
                        else ORATS_IV30_TENOR_TRADING_DAYS
                    )
                    vrp21 = evaluate_vrp_alignment(
                        as_of_utc_sec=int(asset.bars[t]["timestampUtcSec"]),
                        universe=uni,
                        horizon_bars=21,
                        implied_vol_ann=iv_raw,
                        implied_tenor_trading_days=tenor_raw,
                        forecast_vol_ann=hc21.current_vol_ann,
                    )
                    st21[vrp21.status] = st21.get(vrp21.status, 0) + 1
                    if vrp21.status not in ("VALID", "DEGRADED"):
                        continue
                    iv_f = vrp21.implied_vol_ann
                    v_vol21.append(vrp21.vrp_vol_spread)
                    v_var21.append(vrp21.vrp_variance_spread)
                    v_rat21.append(vrp21.vrp_ratio)
                    mm21.append(vrp21.tenor_mismatch_trading_days)
                    iv21.append(iv_f)
                    c21_vol.append(vrp21.forecast_vol_ann)
                    rv21_vol.append(rv21_v)
                    real_spr21.append(iv_f * iv_f - rv21_v * rv21_v)

            n21_val = len(v_vol21)
            iv21_a = np.asarray(iv21, dtype=np.float64)
            c21_a = np.asarray(c21_vol, dtype=np.float64)
            rv21_a = np.asarray(rv21_vol, dtype=np.float64)
            vvar21_a = np.asarray(v_var21, dtype=np.float64)
            rspr21_a = np.asarray(real_spr21, dtype=np.float64)

            horizons_out["H21"] = {
                "horizon_bars": 21,
                "forecast_source": "CAUSAL_CONE_21D_REALIZED_VOL",
                "implied_tenor_trading_days": ORATS_IV30_TENOR_TRADING_DAYS,
                "n_oos_obs": n21_total,
                "n_iv30_aligned": n21_val,
                "iv30_oos_coverage_ratio": (
                    (float(n21_val) / float(n21_total)) if n21_total > 0 else math.nan
                ),
                "status_counts": st21,
                "mean_tenor_mismatch_trading_days": (
                    float(np.mean(mm21)) if n21_val > 0 else math.nan
                ),
                "vrp_vol_spread": _summary_distribution(np.asarray(v_vol21, dtype=np.float64)),
                "vrp_variance_spread": _summary_distribution(vvar21_a),
                "vrp_ratio": _summary_distribution(np.asarray(v_rat21, dtype=np.float64)),
                "realized_iv30_minus_rv_vol": _summary_distribution(iv21_a - rv21_a),
                "realized_vrp_variance_spread": _summary_distribution(rspr21_a),
                "forecast_error_comparison_vol": {
                    "mae_iv30_vs_rv_future": (
                        float(np.mean(np.abs(iv21_a - rv21_a))) if n21_val > 0 else math.nan
                    ),
                    "mae_causal_cone21_vs_rv_future": (
                        float(np.mean(np.abs(c21_a - rv21_a))) if n21_val > 0 else math.nan
                    ),
                    "rmse_iv30_vs_rv_future": (
                        float(math.sqrt(np.mean((iv21_a - rv21_a) ** 2))) if n21_val > 0 else math.nan
                    ),
                    "rmse_causal_cone21_vs_rv_future": (
                        float(math.sqrt(np.mean((c21_a - rv21_a) ** 2))) if n21_val > 0 else math.nan
                    ),
                },
                "vrp_realized_spread_correlation": {
                    "pearson_vrp_cone21_vs_realized": _safe_pearson(vvar21_a, rspr21_a),
                    "spearman_vrp_cone21_vs_realized": _safe_spearman(vvar21_a, rspr21_a),
                },
            }

        by_universe[uni] = {
            "status": "EVALUATED",
            "n_symbols": len(assets),
            "iv30_dataset_coverage": uni_cov.to_strict_json_dict(),
            "horizons": horizons_out,
        }

    return {
        "status": "EVALUATED",
        "usage": "DESCRIPTIVE_REAL_ORATS_IV30_AUDIT",
        "iv30_source": audit.iv30_source,
        "implied_tenor_trading_days": ORATS_IV30_TENOR_TRADING_DAYS,
        "max_iv_staleness_sessions": audit.max_iv_staleness_sessions,
        "orats_post_close_breaches": audit.orats_post_close_breaches,
        "governance": dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        "by_universe": by_universe,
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


def _render_markdown_report(report: Mapping[str, Any]) -> str:
    audit = report["dataset_audit"]
    trunc = report["causal_truncation_audit"]
    joint = report["joint_multiplicity"]
    global_dec = report["global_decision"]
    cones = report["causal_cones_audit"]
    vrp = report["vrp_audit"]

    lines: list[str] = [
        "# Informe Ejecutivo F3-5 — Validación Empírica Confirmatoria Prerregistrada de DR-1 (Volatilidad / Log-HAR-RV / Conos / VRP)",
        "",
        "## 1. Identidad del Experimento, Sellos Criptográficos y Veredicto Global",
        "",
        f"- **Experiment ID:** `{report['experiment_id']}`",
        f"- **Owner Engine:** `{report['owner_engine']}`",
        f"- **Phase:** `{report['phase']}` (`used_sealed_holdout = {report['used_sealed_holdout']}`, `is_holdout_consumed = {report['is_holdout_consumed']}`)",
        f"- **Manifest SHA-256 (20-field DR-7):** `{report['manifest_sha256']}`",
        f"- **Preregistration Envelope SHA-256:** `{report['envelope_sha256']}`",
        f"- **Data Snapshot SHA-256 (169 archivos locales):** `{audit['data_snapshot_sha256']}`",
        f"- **Code Git Commit SHA:** `{report['code_git_commit_sha']}`",
        f"- **Report SHA-256 (`allow_nan=False`):** `{report['report_sha256']}`",
        f"- **MRE Prerregistrado (QLIKE):** `{report['minimum_relevant_effect']}` (`alpha = {report['nominal_alpha']}`, `target_power = {report['target_power']}`)",
        f"- **Veredicto Reproducible Global:** **`{global_dec['decision']}`** → **`{global_dec['resolution']}`** (`implement_authorized = {global_dec['implement_authorized']}`)",
        f"- **Causales del Veredicto Global:** `{', '.join(global_dec['reasons'])}`",
        "",
        "## 2. Auditoría PIT de Datos Reales, Supervivencia, Barrera de Holdout Sellado y Truncamiento Causal",
        "",
        f"- **Modo de selección de universo:** `{audit['selection_mode']}`",
        f"- **Archivos locales inventariados (solo lectura):** `{audit['inventoried_files_count']}` (`research/avwap_oracle`)",
        f"- **Símbolos reales cargados:** `{audit['symbols_loaded']}` (`delisted_count = {audit['delisted_count']}`: `{', '.join(audit['delisted_symbols'])}`)",
        f"- **Particiones DR-1:** `US_FULL` ({len(audit['symbols_by_universe'].get('US_FULL', []))}), `US_INDEX` ({len(audit['symbols_by_universe'].get('US_INDEX', []))} subconjunto ETF), `ADR_DUAL` ({len(audit['symbols_by_universe'].get('ADR_DUAL', []))}), `BYMA_LITE` ({len(audit['symbols_by_universe'].get('BYMA_LITE', []))} → `DATA_UNAVAILABLE`)",
        f"- **Rango efectivo `CONFIRMATORY` (`train + val`):** `{audit['date_min']} .. {audit['date_max']}`",
        f"- **Holdout sellado intacto:** `{report['sealed_holdout'][0]} .. {report['sealed_holdout'][1]}` (`holdout_rows_excluded = {audit['holdout_rows_excluded']}` OHLCV, `orats_holdout_rows_excluded = {audit['orats_holdout_rows_excluded']}` ORATS, **0 barras consumidas**)",
        f"- **OHLCV total / admitidas / cuarentena:** `{audit['rows_total']}` / `{audit['rows_admitted']}` / `{audit['rows_quarantined']}` (`{json.dumps(audit['quarantine_reason_counts'], sort_keys=True)}`)",
        f"- **Splits causales:** `total = {audit['splits_total_rows']}`, `pre_holdout_safe = {audit['splits_pre_holdout_safe_count']}`, `applied = {audit['splits_applied_in_window_count']}`, `holdout_excluded = {audit['splits_holdout_excluded_count']}`, `unsafe_skipped = {audit['splits_unsafe_skipped_count']}`",
        f"- **ORATS IV30 real (`{audit['iv30_source']}`):** `status = {audit['iv30_status']}`, sesiones válidas `{audit['iv30_valid_sessions_total']} / {audit['rows_admitted']}` (`{_fmt(100.0 * audit['iv30_coverage_ratio_total'], '.3f') if audit['iv30_coverage_ratio_total'] is not None else '—'}%`), `orats_post_close_breaches = {audit['orats_post_close_breaches']}`, `max_iv_staleness_sessions = {audit['max_iv_staleness_sessions']}`",
        f"- **Invariantes PIT + DAG Kahn + Truncamiento Causal (`tol=0.0`):** `pit_valid = {report['pit_valid']}`, `dag_valid = {report['dag_valid']}`, `truncation_passed = {trunc['all_passed']}` (`har_max_abs_diff = {trunc['har_max_abs_diff']:.1f}`, `cones_max_abs_diff = {trunc['cones_max_abs_diff']:.1f}`, `symbols_checked = {trunc['n_symbols_checked']}`, delisted: `{', '.join(trunc['delisted_symbols_checked'])}`)",
        "",
        "## 3. Tabla Empírica Principal — Patton (2011) QLIKE, Inferencia HAC/Bootstrap y Veredicto por Universo y Horizonte",
        "",
        "| Universo | H | Estado | Folds | T_oos | QLIKE HAR | QLIKE RW20 | QLIKE ExpMean | ΔQLIKE vs RW20 | ΔQLIKE vs ExpMean | NW t (vs RW20) | p_RW (vs RW20) | p_RW (vs Exp) | p_SPA_c (vs RW20) | p_CircShift | Power@MRE | FoldWin% | Veredicto |",
        "| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ]

    for cell in report["cells"]:
        uni = cell["universe"]
        h = cell["horizon_bars"]
        if cell["status"] != "EVALUATED":
            lines.append(
                f"| `{uni}` | {h} | `{cell['status']}` | 0 | 0 | — | — | — | — | — | — | — | — | — | — | — | — | `{cell['resolution']}` |"
            )
            continue
        m = cell["metrics"]
        inf = cell["inference"]
        pwr = cell["prospective_power"]
        lines.append(
            f"| `{uni}` | {h} | `EVALUATED` | {cell['n_folds']} | {cell['n_oos_dates']} "
            f"| {_fmt(m['qlike_har'])} | {_fmt(m['qlike_rw20'])} | {_fmt(m['qlike_expanding_mean'])} "
            f"| {_fmt(m['mean_daily_qlike_gain_vs_rw20'], '+.4f')} | {_fmt(m['mean_daily_qlike_gain_vs_expanding_mean'], '+.4f')} "
            f"| {_fmt(inf['newey_west_qlike_vs_rw20']['t_stat'], '.2f')} "
            f"| {_fmt(inf['p_romano_wolf_qlike_vs_rw20'])} | {_fmt(inf['p_romano_wolf_qlike_vs_expanding_mean'])} "
            f"| {_fmt(inf['spa_qlike_vs_rw20']['p_consistent'])} | {_fmt(inf['circular_shift_vs_rw20']['p_value'])} "
            f"| {_fmt(pwr['power_at_mre'], '.3f')} | {_fmt(100.0 * cell['oos_positive_fold_ratio'], '.1f') if cell['oos_positive_fold_ratio'] is not None else '—'}% "
            f"| `{cell['decision']}` (`{cell['resolution']}`) |"
        )

    lines.extend(
        [
            "",
            "## 4. Varianza MSE, Campbell-Thompson $R^2_{\\text{OOS}}$, Clark-West (Panel Whole-Date) y MCS 95 % (`alpha = 0.05`)",
            "",
            "| Universo | H | MSE HAR | MSE RW20 | MSE ExpMean | $R^2_{\\text{OOS,var}}$ vs RW20 | $R^2_{\\text{OOS,var}}$ vs Exp | $R^2_{\\text{OOS,log}}$ vs RW20 | $R^2_{\\text{OOS,log}}$ vs Exp | CW t (log vs RW20) | CW t (log vs Exp) | CW t (log vs Const252) | MCS 95% (QLIKE) | MCS 95% (MSE) |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |",
        ]
    )

    for cell in report["cells"]:
        if cell["status"] != "EVALUATED":
            continue
        m = cell["metrics"]
        cw = cell["inference"]["clark_west_panel"]
        mcs_q = ", ".join(cell["mcs_95"]["qlike"]["included_names"])
        mcs_m = ", ".join(cell["mcs_95"]["mse_pct2"]["included_names"])
        lines.append(
            f"| `{cell['universe']}` | {cell['horizon_bars']} "
            f"| {_fmt(m['mse_har'], '.3e')} | {_fmt(m['mse_rw20'], '.3e')} | {_fmt(m['mse_expanding_mean'], '.3e')} "
            f"| {_fmt(m['r2_oos_var_vs_rw20'], '+.4f')} | {_fmt(m['r2_oos_var_vs_expanding_mean'], '+.4f')} "
            f"| {_fmt(m['r2_oos_log_vs_rw20'], '+.4f')} | {_fmt(m['r2_oos_log_vs_expanding_mean'], '+.4f')} "
            f"| {_fmt(cw['log_var_vs_rw20']['t_stat'], '.2f')} | {_fmt(cw['log_var_vs_expanding_mean']['t_stat'], '.2f')} "
            f"| {_fmt(cw['log_var_vs_const_null_252']['t_stat'], '.2f')} "
            f"| `{mcs_q}` | `{mcs_m}` |"
        )

    lines.extend(
        [
            "",
            "## 5. Control Conjunto de Multiplicidad (Familia Simultánea de Universos y Horizontes)",
            "",
            f"- **Hipótesis evaluadas simultáneamente (`M`):** `{joint['n_hypotheses']}` (`{', '.join(joint['hypothesis_names'])}`)",
            f"- **Fechas OOS sincronizadas comunes (`T_oos`):** `{joint['n_common_oos_dates']}` (`B = {joint['n_boot']}`, `horizon_floor = {joint['horizon_floor']}`, `seed = {joint['seed']}`)",
        ]
    )
    if joint["n_hypotheses"] > 0:
        sq_rw = joint["spa_joint_qlike_vs_rw20"]
        sq_ex = joint["spa_joint_qlike_vs_expanding_mean"]
        sm_rw = joint["spa_joint_mse_vs_rw20"]
        sm_ex = joint["spa_joint_mse_vs_expanding_mean"]
        lines.extend(
            [
                f"- **Hansen SPA Conjunto QLIKE vs `CAUSAL_RW20`:** `SPA_l = {_fmt(sq_rw['p_lower'])}`, `SPA_c = {_fmt(sq_rw['p_consistent'])}`, `SPA_u = {_fmt(sq_rw['p_upper'])}` (`T_SPA = {_fmt(sq_rw['t_stat'], '.3f')}`)",
                f"- **Hansen SPA Conjunto QLIKE vs `EXPANDING_MEAN_VAR`:** `SPA_l = {_fmt(sq_ex['p_lower'])}`, `SPA_c = {_fmt(sq_ex['p_consistent'])}`, `SPA_u = {_fmt(sq_ex['p_upper'])}` (`T_SPA = {_fmt(sq_ex['t_stat'], '.3f')}`)",
                f"- **Hansen SPA Conjunto MSE (`pct^2`, invariante de escala) vs `CAUSAL_RW20`:** `SPA_l = {_fmt(sm_rw['p_lower'])}`, `SPA_c = {_fmt(sm_rw['p_consistent'])}`, `SPA_u = {_fmt(sm_rw['p_upper'])}` (`T_SPA = {_fmt(sm_rw['t_stat'], '.3f')}`)",
                f"- **Hansen SPA Conjunto MSE (`pct^2`, invariante de escala) vs `EXPANDING_MEAN_VAR`:** `SPA_l = {_fmt(sm_ex['p_lower'])}`, `SPA_c = {_fmt(sm_ex['p_consistent'])}`, `SPA_u = {_fmt(sm_ex['p_upper'])}` (`T_SPA = {_fmt(sm_ex['t_stat'], '.3f')}`)",
            ]
        )
        mcs_pool = joint.get("mcs_95_by_horizon_pooled", {})
        if mcs_pool:
            for hk, mdata in mcs_pool.items():
                ql_inc = ", ".join(mdata["qlike"]["included_names"])
                ms_inc = ", ".join(mdata["mse_pct2"]["included_names"])
                lines.append(
                    f"- **MCS 95 % Agrupado `{hk}` (`T = {mdata['n_common_dates']}`):** QLIKE=`{{{ql_inc}}}` | MSE=`{{{ms_inc}}}`"
                )

    lines.extend(
        [
            "",
            "## 6. Diagnósticos Auxiliares CPCV / PBO (`EXPERIMENT_ONLY_DIAGNOSTIC`, `is_chronological_simulation = False`)",
            "",
            "| Universo | Símbolos | CPCV Splits (`H=5`) | Media ΔQLIKE CPCV | Frac. Splits > 0 | PBO CSCV (4 Horizontes) | PBO CSCV (3 Modelos, H=5) |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for uni_name, u_diag in report["universe_diagnostics"].items():
        if u_diag["status"] != "EVALUATED":
            lines.append(f"| `{uni_name}` | 0 | — | — | — | — | — |")
            continue
        cpcv = u_diag["cpcv_diagnostic"]
        pbo_h = u_diag["pbo_cscv_horizons_diagnostic"]
        pbo_m = u_diag["pbo_cscv_models_h5_diagnostic"]
        lines.append(
            f"| `{uni_name}` | {u_diag['n_symbols']} | {cpcv['n_splits']} "
            f"| {_fmt(cpcv['mean_qlike_gain_vs_rw20_across_splits'], '+.4f')} "
            f"| {_fmt(100.0 * cpcv['positive_split_fraction'], '.1f') if cpcv['positive_split_fraction'] is not None else '—'}% "
            f"| {_fmt(pbo_h['pbo'], '.3f')} | {_fmt(pbo_m['pbo'], '.3f')} |"
        )

    lines.extend(
        [
            "",
            "## 7. Auditoría Descriptiva de Conos de Volatilidad Causales (`H ∈ {2, 5, 10, 15, 21, 60}`, `CONTEXT_ONLY`)",
            "",
            "| Universo | H | Valid Obs | Cobertura Contemp. `[p10,p90]` (80%) | Cobertura Fwd RV `[p10,p90]` (80%) | Fwd RV `[p25,p75]` (50%) | LOW_VOL | NORMAL | ELEVATED | STRESS |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for uni_name, u_cone in cones["by_universe"].items():
        if u_cone["status"] != "EVALUATED":
            lines.append(f"| `{uni_name}` | — | 0 | `DATA_UNAVAILABLE` | — | — | — | — | — | — |")
            continue
        for hk, hdata in u_cone["horizons"].items():
            ccov = hdata["contemporaneous_quantile_coverage"]
            fcov = hdata["forward_realized_vol_coverage"]
            rsh = hdata["regime_shares"]
            lines.append(
                f"| `{uni_name}` | {hdata['horizon_bars']} | {hdata['n_valid']} "
                f"| {_fmt(100.0 * ccov['in_p10_p90_nominal_80pct'], '.1f') if ccov['in_p10_p90_nominal_80pct'] is not None else '—'}% "
                f"| {_fmt(100.0 * fcov['in_p10_p90_nominal_80pct'], '.1f') if fcov['in_p10_p90_nominal_80pct'] is not None else '—'}% "
                f"| {_fmt(100.0 * fcov['in_p25_p75_nominal_50pct'], '.1f') if fcov['in_p25_p75_nominal_50pct'] is not None else '—'}% "
                f"| {_fmt(100.0 * rsh['LOW_VOL'], '.1f') if rsh['LOW_VOL'] is not None else '—'}% "
                f"| {_fmt(100.0 * rsh['NORMAL'], '.1f') if rsh['NORMAL'] is not None else '—'}% "
                f"| {_fmt(100.0 * rsh['ELEVATED'], '.1f') if rsh['ELEVATED'] is not None else '—'}% "
                f"| {_fmt(100.0 * rsh['STRESS'], '.1f') if rsh['STRESS'] is not None else '—'}% |"
            )

    lines.extend(
        [
            "",
            "## 8. Auditoría Descriptiva de VRP con ORATS IV30 Real (`H ∈ {2, 5, 10, 15, 21}`)",
            "",
        ]
    )
    if vrp["status"] != "EVALUATED":
        lines.append(f"- **Estado VRP:** `{vrp['status']}` (`{vrp.get('reason', '')}`)")
    else:
        lines.extend(
            [
                f"- **Fuente IV30 real:** `{vrp['iv30_source']}` (`tenor = {vrp['implied_tenor_trading_days']}d`, `orats_post_close_breaches = {vrp['orats_post_close_breaches']}`)",
                "",
                "| Universo | H | Fuente Forecast | Aligned OOS | Mismatch (d) | Media VRP Vol | Media VRP Var | Mediana VRP Ratio | P(VRP > 0) | MAE `|IV30-RV|` | MAE `|Model-RV|` | Corr(VRP_Model, RealSpread) | Corr(VRP_RW20, RealSpread) |",
                "| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
            ]
        )
        for uni_name, u_vrp in vrp["by_universe"].items():
            if u_vrp["status"] != "EVALUATED":
                lines.append(f"| `{uni_name}` | — | `{u_vrp['status']}` | 0 | — | — | — | — | — | — | — | — | — |")
                continue
            for hk, hd in u_vrp["horizons"].items():
                fe = hd["forecast_error_comparison_vol"]
                cr = hd["vrp_realized_spread_correlation"]
                mae_model = fe.get("mae_har_vs_rv_future", fe.get("mae_causal_cone21_vs_rv_future"))
                corr_model = cr.get("pearson_vrp_har_vs_realized", cr.get("pearson_vrp_cone21_vs_realized"))
                corr_rw = cr.get("pearson_vrp_rw20_vs_realized")
                lines.append(
                    f"| `{uni_name}` | {hd['horizon_bars']} | `{hd['forecast_source']}` | {hd['n_iv30_aligned']} "
                    f"| {_fmt(hd['mean_tenor_mismatch_trading_days'], '.1f')} "
                    f"| {_fmt(hd['vrp_vol_spread']['mean'], '+.4f')} | {_fmt(hd['vrp_variance_spread']['mean'], '+.4f')} "
                    f"| {_fmt(hd['vrp_ratio']['median'], '.3f')} "
                    f"| {_fmt(100.0 * hd['vrp_vol_spread']['p_gt_zero'], '.1f') if hd['vrp_vol_spread']['p_gt_zero'] is not None else '—'}% "
                    f"| {_fmt(fe['mae_iv30_vs_rv_future'], '.4f')} | {_fmt(mae_model, '.4f')} "
                    f"| {_fmt(corr_model, '+.3f')} | {_fmt(corr_rw, '+.3f')} |"
                )

    lines.extend(
        [
            "",
            "## 9. Gobernanza Científica y Declaración de Honestidad",
            "",
            "- **Cero *p-hacking* / cero re-ajuste post-hoc:** Fórmulas, ventanas (`trainWindow = 252`, `minFitObservations = 60`, `rwWindow = 20`), regularización (`ridgeLambda = 1e-4`), corrección de Jensen (`+0.5 * sigma2_res`) y umbrales (`MRE = 0.02 QLIKE`, `alpha = 0.05`, `min_power_gate = 0.60`) permanecieron estrictamente congelados en su estado exacto de F3-4.",
            "- **Gobernanza Nivel 3 intacta:** `regimeTag = 'EXPERIMENT_ONLY'`, `executionAuthorized = False`, `validationStage = 'UNVALIDATED_CORE'` (y `CONTEXT_ONLY` para conos causales).",
            f"- **Holdout sellado preservado:** El período `{report['sealed_holdout'][0]} .. {report['sealed_holdout'][1]}` (`126` ruedas) no fue consumido (`is_holdout_consumed = {report['is_holdout_consumed']}`).",
            "- **Cero fabricación sintética:** `BYMA_LITE` tiene 0 series locales en disco y se reporta honestamente como `DATA_UNAVAILABLE`; los spreads VRP provienen 100 % de ORATS `iv_30d_summary_dec` real con causalidad verificada (`0` brechas post-cierre).",
            "",
        ]
    )
    return "\n".join(lines)


def run_empirical_validation(
    *,
    manifest_path: Path,
    report_dir: Path,
    data_root: Path | None = None,
    registry_path: Path | str = ":memory:",
    symbols_filter: Sequence[str] | None = None,
    verify_snapshot_sha: bool | None = None,
    allow_small_sample_test_splits: bool = False,
    authorize_final_holdout: bool = False,
    n_boot_override: int | None = None,
) -> dict[str, Any]:
    """Execute the pre-registered confirmatory DR-1 empirical validation and emit JSON + MD reports."""
    prereg: LoadedDr1Preregistration = load_dr1_empirical_manifest(manifest_path)
    manifest = prereg.manifest

    allow_holdout = bool(authorize_final_holdout) and manifest.phase == "HOLD_OUT_EVALUATION"
    if manifest.phase == "CONFIRMATORY" and authorize_final_holdout:
        raise HoldoutBarrierBreachError(
            "Cannot authorize final holdout while manifest.phase == 'CONFIRMATORY'"
        )
    if manifest.phase == "HOLD_OUT_EVALUATION" and not authorize_final_holdout:
        raise HoldoutBarrierBreachError(
            "HOLD_OUT_EVALUATION manifest requires explicit authorize_final_holdout=True"
        )

    hp = prereg.hyperparameter_space_spec
    train_window_har = int(hp.get("train_window", manifest.decision_thresholds.get("train_window_har", 252)))
    expanding_window_har = bool(hp.get("expanding_window", False))
    min_fit_obs = int(
        hp.get("min_fit_observations", manifest.decision_thresholds.get("min_fit_observations", 60))
    )
    ridge_lambda = float(hp.get("ridge_lambda", manifest.decision_thresholds.get("ridge_lambda", 1e-4)))
    eps = float(hp.get("eps", manifest.decision_thresholds.get("eps", 1e-10)))
    rw_window = int(hp.get("rw_window", manifest.decision_thresholds.get("rw_window", 20)))
    max_iv_staleness = int(
        hp.get(
            "max_iv_staleness_sessions",
            manifest.decision_thresholds.get("max_iv_staleness_sessions", DEFAULT_MAX_IV_STALENESS_SESSIONS),
        )
    )
    cone_horizons = tuple(int(h) for h in hp.get("cone_horizons", list(CONE_HORIZONS)))
    cone_lookback = int(hp.get("cone_lookback_obs", 252))
    cone_min_obs = int(hp.get("cone_min_obs", 60))
    embargo_min = int(hp.get("embargo_bars_min", manifest.decision_thresholds.get("embargo_bars", 15)))
    mcs_alpha = float(hp.get("mcs_alpha", prereg.nominal_alpha))

    wf_train_cfg = int(hp.get("walkforward_train_sessions", 504))
    wf_cal_cfg = int(hp.get("walkforward_cal_sessions", 126))
    wf_test_cfg = int(hp.get("walkforward_test_sessions", 126))
    wf_step_cfg = int(hp.get("walkforward_step_sessions", 126))

    n_boot = (
        int(n_boot_override)
        if n_boot_override is not None
        else int(
            hp.get(
                "bootstrap_replicates",
                manifest.decision_thresholds.get("bootstrap_replicates", 2000),
            )
        )
    )
    seed = int(manifest.random_seed)
    alpha = float(prereg.nominal_alpha)
    target_power = float(prereg.target_power)
    min_power_gate = float(manifest.decision_thresholds.get("min_power_gate", 0.60))
    min_wf_ratio = float(manifest.decision_thresholds.get("min_oos_positive_fold_ratio", 0.60))
    mre_qlike = float(prereg.minimum_relevant_effect)

    eff_data_root = (Path(data_root) if data_root is not None else default_oracle_data_root()).resolve()
    dataset = load_pit_volatility_dataset(
        data_root=eff_data_root,
        phase=manifest.phase,
        sealed_holdout_start=manifest.sealed_holdout[0],
        allow_holdout=allow_holdout,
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

    dag_report = _verify_dr1_empirical_dag()
    all_pit_valid = all(r.valid for r in dataset.pit_reports_by_symbol.values())

    # 1. Causal replay & truncation audit (tol=0.0, future perturbation) for BOTH Log-HAR-RV & Cones
    max_h = max(prereg.horizons)
    trunc_audit = _run_causal_truncation_audit(
        dataset,
        train_window=train_window_har,
        expanding_window=expanding_window_har,
        min_fit_observations=min_fit_obs,
        ridge_lambda=ridge_lambda,
        eps=eps,
        rw_window=rw_window,
        cone_horizons=cone_horizons,
        cone_lookback=cone_lookback,
        cone_min_obs=cone_min_obs,
        max_h=max_h,
    )
    all_trunc_ok = bool(trunc_audit["all_passed"])

    # 2. Precompute & memoize verbatim DR-1 engine series per physical symbol to avoid
    # redundant computation across US_FULL / US_INDEX overlap (identical LOG_HAR_OLS_RIDGE math)
    cached_daily_cc: dict[str, np.ndarray] = {}
    cached_har: dict[tuple[str, str, int], tuple[HarForecastResultPy, ...]] = {}
    cached_exp_var: dict[tuple[str, int], tuple[float, ...]] = {}
    cached_cones: dict[tuple[str, str], tuple[CausalVolatilityConesSnapshotPy, ...]] = {}

    unique_assets_by_sym: dict[str, tuple[VolatilityUniverse, VolatilityAssetSeries]] = {}
    for uni in prereg.universe_partitions:
        for asset in dataset.assets_by_universe.get(uni, ()):
            if asset.symbol not in unique_assets_by_sym:
                prim_u = dataset.symbol_metadata[asset.symbol].primary_universe
                unique_assets_by_sym[asset.symbol] = (prim_u, asset)

    for sym, (prim_u, asset) in sorted(unique_assets_by_sym.items()):
        daily_pts = compute_daily_ohlc_variance_series(asset.bars)
        cached_daily_cc[sym] = np.asarray([p.cc_squared_return for p in daily_pts], dtype=np.float64)
        u_key = "BYMA_LITE" if prim_u == "BYMA_LITE" else "US_EQ"
        for h in prereg.horizons:
            cached_har[(sym, u_key, h)] = evaluate_causal_har_forecast_series(
                asset.bars,
                universe=prim_u,
                horizon_bars=h,
                train_window=train_window_har,
                expanding_window=expanding_window_har,
                min_fit_observations=min_fit_obs,
                ridge_lambda=ridge_lambda,
                eps=eps,
                rw_window=rw_window,
            )
            cached_exp_var[(sym, h)] = _compute_causal_expanding_mean_var_series(
                asset.bars,
                horizon_bars=h,
                eps=eps,
            )
        cached_cones[(sym, u_key)] = compute_causal_volatility_cones_series(
            asset.bars,
            universe=prim_u,
            horizons=cone_horizons,
            lookback_obs=cone_lookback,
            min_cone_obs=cone_min_obs,
        )

    # 3. Evaluate all universes across H in {2, 5, 10, 15}
    raw_cells: list[dict[str, Any]] = []
    universe_diagnostics: dict[str, dict[str, Any]] = {}
    daily_series_store: dict[str, dict[str, Any]] = {}
    oos_vrp_records: dict[tuple[VolatilityUniverse, int], list[dict[str, Any]]] = {}
    oos_dates_by_uni: dict[VolatilityUniverse, set[str]] = {}
    spy_direct_cw_audit: dict[str, Any] = {}

    n_joint_hypotheses = max(
        1, len(dataset.audit_summary.universes_available) * len(prereg.horizons)
    )
    sqrt_252 = math.sqrt(float(TRADING_DAYS_PER_YEAR))

    for uni in prereg.universe_partitions:
        assets = dataset.assets_by_universe.get(uni, ())
        if len(assets) == 0:
            universe_diagnostics[uni] = {"status": "DATA_UNAVAILABLE", "n_symbols": 0}
            for h in prereg.horizons:
                c_man = _build_cell_manifest(manifest, universe=uni, horizon_bars=h)
                raw_cells.append(
                    _unavailable_cell_payload(
                        universe=uni,
                        horizon_bars=h,
                        mre_qlike=mre_qlike,
                        cell_manifest=c_man,
                    )
                )
            continue

        u_cache_key = "BYMA_LITE" if uni == "BYMA_LITE" else "US_EQ"
        uni_horizon_daily_ql_gain: dict[int, dict[str, float]] = {}
        uni_h5_daily_neg_ql_models: dict[str, np.ndarray] | None = None
        cpcv_diag_summary: dict[str, Any] = {}
        oos_dates_by_uni[uni] = set()

        for h in prereg.horizons:
            panel_obs: list[dict[str, Any]] = []
            for asset in assets:
                sym = asset.symbol
                bars = asset.bars
                n_b = len(bars)
                fc_seq = cached_har[(sym, u_cache_key, h)]
                exp_seq = cached_exp_var[(sym, h)]
                cc_arr = cached_daily_cc[sym]

                for t in range(n_b - h):
                    fc = fc_seq[t]
                    if fc.status not in ("VALID", "DEGRADED"):
                        continue
                    exp_v = exp_seq[t]
                    if not (
                        math.isfinite(fc.forecast_daily_variance)
                        and math.isfinite(fc.rw_baseline_daily_variance)
                        and math.isfinite(fc.const_null_daily_variance)
                        and math.isfinite(exp_v)
                    ):
                        continue
                    fut_sl = cc_arr[t + 1 : t + h + 1]
                    if not (np.all(np.isfinite(fut_sl)) and np.all(fut_sl >= 0.0)):
                        continue

                    rv_daily = max(eps, float(np.mean(fut_sl)))
                    har_var = max(eps, fc.forecast_daily_variance)
                    rw_var = max(eps, fc.rw_baseline_daily_variance)
                    exp_var = max(eps, exp_v)
                    const_var = max(eps, fc.const_null_daily_variance)

                    bar_t = bars[t]
                    panel_obs.append(
                        {
                            "symbol": sym,
                            "entry_index": t,
                            "resolve_index": t + h,
                            "signal_date": str(bar_t["trade_date"]),
                            "resolve_date": str(bars[t + h]["trade_date"]),
                            "timestamp_utc_sec": int(bar_t["timestampUtcSec"]),
                            "iv30": bar_t.get("iv30"),
                            "iv30_tenor_trading_days": bar_t.get("iv30_tenor_trading_days"),
                            "realized_var": rv_daily,
                            "har_var": har_var,
                            "rw_var": rw_var,
                            "exp_var": exp_var,
                            "const_var": const_var,
                            "har_vol_ann": math.sqrt(har_var) * sqrt_252,
                            "rw_vol_ann": math.sqrt(rw_var) * sqrt_252,
                            "realized_vol_ann": math.sqrt(rv_daily) * sqrt_252,
                        }
                    )

            panel_obs.sort(key=lambda r: (r["signal_date"], r["symbol"]))
            signal_dates = [r["signal_date"] for r in panel_obs]
            resolve_dates = [r["resolve_date"] for r in panel_obs]
            unique_sig_dates = sorted(set(signal_dates))
            n_u_dates = len(unique_sig_dates)

            embargo_bars = max(embargo_min, h)
            tr_sz, va_sz, te_sz, st_sz = wf_train_cfg, wf_cal_cfg, wf_test_cfg, wf_step_cfg
            if allow_small_sample_test_splits and (tr_sz + va_sz + te_sz + 2 * embargo_bars >= n_u_dates):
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
            assert zero_overlap, f"Causal label overlap detected in ({uni}, H={h}) walk-forward splits!"

            # Diagnostic-only CPCV on primary horizon H=5 (is_chronological_simulation=False)
            if h == manifest.horizon_bars or not cpcv_diag_summary:
                cpcv_res = generate_cpcv_diagnostic_splits(
                    signal_dates,
                    resolve_dates,
                    n_groups=6,
                    k_test_groups=2,
                    embargo_periods=embargo_bars,
                )
                cpcv_split_gains: list[float] = []
                for sp in cpcv_res.splits:
                    if not sp.test_indices:
                        continue
                    sp_rv = np.asarray([panel_obs[idx]["realized_var"] for idx in sp.test_indices], dtype=np.float64)
                    sp_har = np.asarray([panel_obs[idx]["har_var"] for idx in sp.test_indices], dtype=np.float64)
                    sp_rw = np.asarray([panel_obs[idx]["rw_var"] for idx in sp.test_indices], dtype=np.float64)
                    sp_gain = float(np.mean(_pointwise_qlike(sp_rv, sp_rw) - _pointwise_qlike(sp_rv, sp_har)))
                    cpcv_split_gains.append(sp_gain)
                cpcv_diag_summary = {
                    "horizon_bars": h,
                    "n_groups": cpcv_res.n_groups,
                    "k_test_groups": cpcv_res.k_test_groups,
                    "n_splits": cpcv_res.n_splits,
                    "mean_qlike_gain_vs_rw20_across_splits": (
                        float(np.mean(cpcv_split_gains)) if cpcv_split_gains else math.nan
                    ),
                    "positive_split_fraction": (
                        float(sum(1 for g in cpcv_split_gains if g > 0.0)) / float(len(cpcv_split_gains))
                        if cpcv_split_gains
                        else math.nan
                    ),
                    "is_chronological_simulation": False,
                    "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                    "regime_tag": cpcv_res.regime_tag,
                }

            # Strictly ex-ante Fold-0 train daily cross-sectional QLIKE-diff sigma (prospective power)
            tr0_date_diff_rw: dict[str, list[float]] = {}
            tr0_date_diff_exp: dict[str, list[float]] = {}
            for tr_i in folds[0].train_indices:
                rec0 = panel_obs[tr_i]
                sd0 = str(rec0["signal_date"])
                rv0 = float(rec0["realized_var"])
                har0 = float(rec0["har_var"])
                rw0 = float(rec0["rw_var"])
                exp0 = float(rec0["exp_var"])
                ql_har0 = (rv0 / har0) - math.log(rv0 / har0) - 1.0
                ql_rw0 = (rv0 / rw0) - math.log(rv0 / rw0) - 1.0
                ql_exp0 = (rv0 / exp0) - math.log(rv0 / exp0) - 1.0
                tr0_date_diff_rw.setdefault(sd0, []).append(ql_rw0 - ql_har0)
                tr0_date_diff_exp.setdefault(sd0, []).append(ql_exp0 - ql_har0)

            tr0_daily_rw = [float(np.mean(tr0_date_diff_rw[d])) for d in sorted(tr0_date_diff_rw.keys())]
            tr0_daily_exp = [float(np.mean(tr0_date_diff_exp[d])) for d in sorted(tr0_date_diff_exp.keys())]
            ex_ante_sigma_rw = float(np.std(tr0_daily_rw, ddof=1)) if len(tr0_daily_rw) >= 2 else math.nan
            ex_ante_sigma_exp = float(np.std(tr0_daily_exp, ddof=1)) if len(tr0_daily_exp) >= 2 else math.nan
            if not (math.isfinite(ex_ante_sigma_rw) and ex_ante_sigma_rw > 1e-12):
                tr0_pt_rw = [v for vals in tr0_date_diff_rw.values() for v in vals]
                ex_ante_sigma_rw = float(np.std(tr0_pt_rw, ddof=1)) if len(tr0_pt_rw) >= 2 else 0.15

            # Collect chronological OOS test observations & fold summaries
            oos_indices: list[int] = []
            fold_summaries: list[dict[str, Any]] = []
            vrp_recs_cell: list[dict[str, Any]] = []

            for f in folds:
                if len(f.test_indices) == 0:
                    continue
                f_date_ql_har: dict[str, list[float]] = {}
                f_date_ql_rw: dict[str, list[float]] = {}
                f_date_ql_exp: dict[str, list[float]] = {}

                for te_i in f.test_indices:
                    rec = panel_obs[te_i]
                    oos_indices.append(te_i)
                    vrp_recs_cell.append(rec)
                    sd = str(rec["signal_date"])
                    rv_v = float(rec["realized_var"])
                    h_v = float(rec["har_var"])
                    r_v = float(rec["rw_var"])
                    e_v = float(rec["exp_var"])
                    f_date_ql_har.setdefault(sd, []).append((rv_v / h_v) - math.log(rv_v / h_v) - 1.0)
                    f_date_ql_rw.setdefault(sd, []).append((rv_v / r_v) - math.log(rv_v / r_v) - 1.0)
                    f_date_ql_exp.setdefault(sd, []).append((rv_v / e_v) - math.log(rv_v / e_v) - 1.0)

                f_dates = sorted(f_date_ql_har.keys())
                f_ql_har = float(np.mean([float(np.mean(f_date_ql_har[d])) for d in f_dates]))
                f_ql_rw = float(np.mean([float(np.mean(f_date_ql_rw[d])) for d in f_dates]))
                f_ql_exp = float(np.mean([float(np.mean(f_date_ql_exp[d])) for d in f_dates]))
                fold_summaries.append(
                    {
                        "fold_id": f.fold_id,
                        "train_window": [str(f.train_start), str(f.train_end)],
                        "cal_window": [str(f.val_start), str(f.val_end)] if f.val_start is not None else None,
                        "test_window": [str(f.test_start), str(f.test_end)],
                        "n_train": len(f.train_indices),
                        "n_purged_train": len(f.purged_train_indices),
                        "n_cal": len(f.val_indices),
                        "n_purged_cal": len(f.purged_val_indices),
                        "n_embargoed": len(f.embargoed_indices),
                        "n_test": len(f.test_indices),
                        "n_test_dates": len(f_dates),
                        "qlike_har": f_ql_har,
                        "qlike_rw20": f_ql_rw,
                        "qlike_expanding_mean": f_ql_exp,
                        "qlike_gain_vs_rw20": f_ql_rw - f_ql_har,
                        "qlike_gain_vs_expanding_mean": f_ql_exp - f_ql_har,
                        "beats_rw20": bool(f_ql_har < f_ql_rw),
                        "beats_both_baselines": bool(f_ql_har < min(f_ql_rw, f_ql_exp)),
                    }
                )

            oos_vrp_records[(uni, h)] = vrp_recs_cell
            oos_pos_fold_ratio = (
                float(sum(1 for fs in fold_summaries if fs["beats_both_baselines"]))
                / float(len(fold_summaries))
                if fold_summaries
                else math.nan
            )
            oos_pos_fold_vs_rw_ratio = (
                float(sum(1 for fs in fold_summaries if fs["beats_rw20"]))
                / float(len(fold_summaries))
                if fold_summaries
                else math.nan
            )

            # Pooled OOS arrays
            oos_dates_list = [str(panel_obs[i]["signal_date"]) for i in oos_indices]
            oos_syms_list = [str(panel_obs[i]["symbol"]) for i in oos_indices]
            rv_arr = np.asarray([panel_obs[i]["realized_var"] for i in oos_indices], dtype=np.float64)
            har_arr = np.asarray([panel_obs[i]["har_var"] for i in oos_indices], dtype=np.float64)
            rw_arr = np.asarray([panel_obs[i]["rw_var"] for i in oos_indices], dtype=np.float64)
            exp_arr = np.asarray([panel_obs[i]["exp_var"] for i in oos_indices], dtype=np.float64)
            const_arr = np.asarray([panel_obs[i]["const_var"] for i in oos_indices], dtype=np.float64)

            qlike_har = qlike_loss(rv_arr, har_arr)
            qlike_rw = qlike_loss(rv_arr, rw_arr)
            qlike_exp = qlike_loss(rv_arr, exp_arr)
            qlike_const = qlike_loss(rv_arr, const_arr)

            mse_har = variance_mse(rv_arr, har_arr)
            mse_rw = variance_mse(rv_arr, rw_arr)
            mse_exp = variance_mse(rv_arr, exp_arr)
            mse_const = variance_mse(rv_arr, const_arr)

            log_rv = np.log(rv_arr + eps)
            log_har = np.log(har_arr + eps)
            log_rw = np.log(rw_arr + eps)
            log_exp = np.log(exp_arr + eps)
            log_const = np.log(const_arr + eps)

            r2_var_vs_rw = _campbell_thompson_r2(rv_arr, har_arr, rw_arr)
            r2_var_vs_exp = _campbell_thompson_r2(rv_arr, har_arr, exp_arr)
            r2_var_vs_const = _campbell_thompson_r2(rv_arr, har_arr, const_arr)
            r2_log_vs_rw = _campbell_thompson_r2(log_rv, log_har, log_rw)
            r2_log_vs_exp = _campbell_thompson_r2(log_rv, log_har, log_exp)
            r2_log_vs_const = _campbell_thompson_r2(log_rv, log_har, log_const)

            # Whole-date cross-sectional aggregation
            pw_ql_har = _pointwise_qlike(rv_arr, har_arr)
            pw_ql_rw = _pointwise_qlike(rv_arr, rw_arr)
            pw_ql_exp = _pointwise_qlike(rv_arr, exp_arr)
            pw_ql_const = _pointwise_qlike(rv_arr, const_arr)

            pw_mse_har_pct2 = ((rv_arr - har_arr) * VAR_TEST_SCALE) ** 2
            pw_mse_rw_pct2 = ((rv_arr - rw_arr) * VAR_TEST_SCALE) ** 2
            pw_mse_exp_pct2 = ((rv_arr - exp_arr) * VAR_TEST_SCALE) ** 2

            date_ql_har: dict[str, list[float]] = {}
            date_ql_rw: dict[str, list[float]] = {}
            date_ql_exp: dict[str, list[float]] = {}
            date_ql_const: dict[str, list[float]] = {}
            date_mse_har: dict[str, list[float]] = {}
            date_mse_rw: dict[str, list[float]] = {}
            date_mse_exp: dict[str, list[float]] = {}

            asset_date_har: dict[str, dict[str, float]] = {a.symbol: {} for a in assets}
            asset_date_rv: dict[str, dict[str, float]] = {a.symbol: {} for a in assets}
            asset_date_rw: dict[str, dict[str, float]] = {a.symbol: {} for a in assets}

            for pos in range(len(oos_indices)):
                sd = oos_dates_list[pos]
                sym = oos_syms_list[pos]
                date_ql_har.setdefault(sd, []).append(float(pw_ql_har[pos]))
                date_ql_rw.setdefault(sd, []).append(float(pw_ql_rw[pos]))
                date_ql_exp.setdefault(sd, []).append(float(pw_ql_exp[pos]))
                date_ql_const.setdefault(sd, []).append(float(pw_ql_const[pos]))
                date_mse_har.setdefault(sd, []).append(float(pw_mse_har_pct2[pos]))
                date_mse_rw.setdefault(sd, []).append(float(pw_mse_rw_pct2[pos]))
                date_mse_exp.setdefault(sd, []).append(float(pw_mse_exp_pct2[pos]))

                asset_date_har[sym][sd] = float(har_arr[pos])
                asset_date_rv[sym][sd] = float(rv_arr[pos])
                asset_date_rw[sym][sd] = float(rw_arr[pos])

            ordered_dates = sorted(date_ql_har.keys())
            n_oos_dates = len(ordered_dates)
            if h == manifest.horizon_bars or not oos_dates_by_uni[uni]:
                oos_dates_by_uni[uni] = set(ordered_dates)

            d_ql_har = np.asarray([float(np.mean(date_ql_har[d])) for d in ordered_dates], dtype=np.float64)
            d_ql_rw = np.asarray([float(np.mean(date_ql_rw[d])) for d in ordered_dates], dtype=np.float64)
            d_ql_exp = np.asarray([float(np.mean(date_ql_exp[d])) for d in ordered_dates], dtype=np.float64)
            d_ql_const = np.asarray([float(np.mean(date_ql_const[d])) for d in ordered_dates], dtype=np.float64)

            d_mse_har_p2 = np.asarray([float(np.mean(date_mse_har[d])) for d in ordered_dates], dtype=np.float64)
            d_mse_rw_p2 = np.asarray([float(np.mean(date_mse_rw[d])) for d in ordered_dates], dtype=np.float64)
            d_mse_exp_p2 = np.asarray([float(np.mean(date_mse_exp[d])) for d in ordered_dates], dtype=np.float64)

            d_ql_gain_rw = d_ql_rw - d_ql_har
            d_ql_gain_exp = d_ql_exp - d_ql_har
            d_ql_gain_const = d_ql_const - d_ql_har

            d_mse_gain_rw_p2 = d_mse_rw_p2 - d_mse_har_p2
            d_mse_gain_exp_p2 = d_mse_exp_p2 - d_mse_har_p2

            mean_daily_ql_gain_rw = float(np.mean(d_ql_gain_rw))
            mean_daily_ql_gain_exp = float(np.mean(d_ql_gain_exp))
            net_qlike_skill = min(mean_daily_ql_gain_rw, mean_daily_ql_gain_exp)

            uni_horizon_daily_ql_gain[h] = {
                d: float(v) for d, v in zip(ordered_dates, d_ql_gain_rw)
            }
            if h == manifest.horizon_bars:
                uni_h5_daily_neg_ql_models = {
                    "LOG_HAR_RV": -d_ql_har,
                    "CAUSAL_RW20": -d_ql_rw,
                    "EXPANDING_MEAN_VAR": -d_ql_exp,
                }

            # HAC Newey-West (lag = max(H - 1, 1))
            lag_h = max(h - 1, 1)
            nw_ql_rw = newey_west_se(d_ql_gain_rw, max_lag=lag_h)
            nw_ql_exp = newey_west_se(d_ql_gain_exp, max_lag=lag_h)
            nw_mse_rw = newey_west_se(d_mse_gain_rw_p2, max_lag=lag_h)
            nw_mse_exp = newey_west_se(d_mse_gain_exp_p2, max_lag=lag_h)

            # Whole-date panel Clark-West tests (log-var & var space) vs RW20, EXPANDING_MEAN_VAR & CONST_NULL_252
            cw_log_rw = _panel_clark_west(log_rv, log_rw, log_har, oos_dates_list, max_lag=lag_h)
            cw_log_exp = _panel_clark_west(log_rv, log_exp, log_har, oos_dates_list, max_lag=lag_h)
            cw_log_const = _panel_clark_west(log_rv, log_const, log_har, oos_dates_list, max_lag=lag_h)

            cw_var_rw = _panel_clark_west(
                rv_arr, rw_arr, har_arr, oos_dates_list, max_lag=lag_h, scale=VAR_TEST_SCALE
            )
            cw_var_exp = _panel_clark_west(
                rv_arr, exp_arr, har_arr, oos_dates_list, max_lag=lag_h, scale=VAR_TEST_SCALE
            )
            cw_var_const = _panel_clark_west(
                rv_arr, const_arr, har_arr, oos_dates_list, max_lag=lag_h, scale=VAR_TEST_SCALE
            )

            # Direct single-asset SPY Clark-West verification check (exact 1D parity check)
            if uni == "US_INDEX" and "SPY" in asset_date_har:
                spy_mask = np.asarray([s == "SPY" for s in oos_syms_list], dtype=bool)
                if int(np.sum(spy_mask)) >= 4:
                    spy_lrv = log_rv[spy_mask]
                    spy_lhar = log_har[spy_mask]
                    spy_lrw = log_rw[spy_mask]
                    spy_lexp = log_exp[spy_mask]
                    spy_lcon = log_const[spy_mask]
                    spy_dates_h = [d for d, m in zip(oos_dates_list, spy_mask) if m]

                    spy_cw_const_direct = clark_west_nested_test(
                        spy_lrv - spy_lcon,
                        spy_lrv - spy_lhar,
                        spy_lcon,
                        spy_lhar,
                        max_lag=lag_h,
                    )
                    spy_cw_const_panel = _panel_clark_west(
                        spy_lrv, spy_lcon, spy_lhar, spy_dates_h, max_lag=lag_h
                    )
                    parity_diff = (
                        abs(spy_cw_const_direct.t_stat - spy_cw_const_panel.t_stat)
                        if (
                            math.isfinite(spy_cw_const_direct.t_stat)
                            and math.isfinite(spy_cw_const_panel.t_stat)
                        )
                        else math.nan
                    )
                    spy_direct_cw_audit[f"H{h}"] = {
                        "horizon_bars": h,
                        "n_obs": spy_cw_const_direct.n_obs,
                        "log_var_vs_rw20": _format_clark_west(
                            clark_west_nested_test(
                                spy_lrv - spy_lrw, spy_lrv - spy_lhar, spy_lrw, spy_lhar, max_lag=lag_h
                            )
                        ),
                        "log_var_vs_expanding_mean": _format_clark_west(
                            clark_west_nested_test(
                                spy_lrv - spy_lexp, spy_lrv - spy_lhar, spy_lexp, spy_lhar, max_lag=lag_h
                            )
                        ),
                        "log_var_vs_const_null_252_direct": _format_clark_west(spy_cw_const_direct),
                        "panel_helper_t_stat_parity_abs_diff": parity_diff,
                    }

            # Whole-date stationary bootstrap (B=2000, horizon_floor=H, seed=42)
            boot_h = whole_date_stationary_bootstrap(
                n_oos_dates,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
            )
            se_b_ql_rw, ci_lo_ql_rw, ci_hi_ql_rw = _bootstrap_ci_95(d_ql_gain_rw, boot_h.indices)
            se_b_ql_exp, ci_lo_ql_exp, ci_hi_ql_exp = _bootstrap_ci_95(d_ql_gain_exp, boot_h.indices)
            se_b_mse_rw, ci_lo_mse_rw, ci_hi_mse_rw = _bootstrap_ci_95(d_mse_gain_rw_p2, boot_h.indices)
            se_b_mse_exp, ci_lo_mse_exp, ci_hi_mse_exp = _bootstrap_ci_95(d_mse_gain_exp_p2, boot_h.indices)

            # Synchronized circular shift null (unbalanced delisted-safe NaN mask, min_shift=H)
            sorted_syms = sorted(asset_date_har.keys())
            aligned_har = {
                sym: np.asarray(
                    [asset_date_har[sym].get(d, math.nan) for d in ordered_dates],
                    dtype=np.float64,
                )
                for sym in sorted_syms
            }
            aligned_rv = {
                sym: np.asarray(
                    [asset_date_rv[sym].get(d, math.nan) for d in ordered_dates],
                    dtype=np.float64,
                )
                for sym in sorted_syms
            }
            rw_panel_mat = np.column_stack(
                [
                    np.asarray(
                        [asset_date_rw[sym].get(d, math.nan) for d in ordered_dates],
                        dtype=np.float64,
                    )
                    for sym in sorted_syms
                ]
            )
            valid_rw_rv = np.isfinite(rw_panel_mat) & np.isfinite(
                np.column_stack([aligned_rv[s] for s in sorted_syms])
            )
            ql_rw_panel = np.full_like(rw_panel_mat, math.nan)
            rv_panel_mat = np.column_stack([aligned_rv[s] for s in sorted_syms])
            if np.any(valid_rw_rv):
                ratio_rw = rv_panel_mat[valid_rw_rv] / rw_panel_mat[valid_rw_rv]
                ql_rw_panel[valid_rw_rv] = ratio_rw - np.log(ratio_rw) - 1.0

            def _panel_qlike_gain_stat(
                shifted_har_mat: np.ndarray,
                rv_mat: np.ndarray,
                _ql_rw: np.ndarray = ql_rw_panel,
            ) -> float:
                mask = np.isfinite(shifted_har_mat) & np.isfinite(rv_mat) & np.isfinite(_ql_rw)
                counts = np.sum(mask, axis=1)
                active_rows = counts > 0
                if not np.any(active_rows):
                    return math.nan
                safe_har = np.where(mask, shifted_har_mat, 1.0)
                safe_rv = np.where(mask, rv_mat, 1.0)
                ratio = safe_rv / safe_har
                ql_har_m = ratio - np.log(ratio) - 1.0
                diff = np.where(mask, _ql_rw - ql_har_m, 0.0)
                daily_means = np.sum(diff[active_rows], axis=1) / counts[active_rows].astype(np.float64)
                return float(np.mean(daily_means))

            def _panel_neg_qlike_stat(
                shifted_har_mat: np.ndarray,
                rv_mat: np.ndarray,
            ) -> float:
                mask = np.isfinite(shifted_har_mat) & np.isfinite(rv_mat)
                counts = np.sum(mask, axis=1)
                active_rows = counts > 0
                if not np.any(active_rows):
                    return math.nan
                safe_har = np.where(mask, shifted_har_mat, 1.0)
                safe_rv = np.where(mask, rv_mat, 1.0)
                ratio = safe_rv / safe_har
                neg_ql = np.where(mask, -(ratio - np.log(ratio) - 1.0), 0.0)
                daily_means = np.sum(neg_ql[active_rows], axis=1) / counts[active_rows].astype(np.float64)
                return float(np.mean(daily_means))

            shift_vs_rw = synchronized_circular_shift_null(
                aligned_har,
                aligned_rv,
                _panel_qlike_gain_stat,
                n_shifts=n_boot,
                min_shift=h,
                seed=seed,
                alternative="greater",
            )
            assert shift_vs_rw.p_value >= 1.0 / float(n_boot + 1) - 1e-15

            shift_neg_ql = synchronized_circular_shift_null(
                aligned_har,
                aligned_rv,
                _panel_neg_qlike_stat,
                n_shifts=n_boot,
                min_shift=h,
                seed=seed,
                alternative="greater",
            )
            assert shift_neg_ql.p_value >= 1.0 / float(n_boot + 1) - 1e-15

            # Prospective power & MDE (strictly ex-ante Fold-0 train sigma; never observed effect)
            power_res = prospective_power_and_mde(
                n_obs=max(2, n_oos_dates),
                sigma=ex_ante_sigma_rw,
                mre=mre_qlike,
                alpha=alpha,
                target_power=target_power,
                min_power_gate=min_power_gate,
                n_hypotheses=n_joint_hypotheses,
                effective_n_multiplier=float(h),
            )

            # Cell-level Hansen SPA (QLIKE & scale-invariant MSE pct^2)
            spa_ql_rw = _safe_spa(d_ql_gain_rw[:, None], n_boot=n_boot, horizon_floor=h, seed=seed)
            spa_ql_exp = _safe_spa(d_ql_gain_exp[:, None], n_boot=n_boot, horizon_floor=h, seed=seed)
            spa_mse_rw = _safe_spa(d_mse_gain_rw_p2[:, None], n_boot=n_boot, horizon_floor=h, seed=seed)
            spa_mse_exp = _safe_spa(d_mse_gain_exp_p2[:, None], n_boot=n_boot, horizon_floor=h, seed=seed)

            # 95% Model Confidence Set (alpha = 0.05) across {LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR}
            mcs_ql: ModelConfidenceSetResult = model_confidence_set(
                np.column_stack([d_ql_har, d_ql_rw, d_ql_exp]),
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=MODEL_NAMES_3,
            )
            mcs_mse: ModelConfidenceSetResult = model_confidence_set(
                np.column_stack([d_mse_har_p2, d_mse_rw_p2, d_mse_exp_p2]),
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=MODEL_NAMES_3,
            )

            hyp_key = f"{uni}:H{h}"
            daily_series_store[hyp_key] = {
                "dates": ordered_dates,
                "qlike_vs_rw20": {d: float(v) for d, v in zip(ordered_dates, d_ql_gain_rw)},
                "qlike_vs_exp": {d: float(v) for d, v in zip(ordered_dates, d_ql_gain_exp)},
                "mse_vs_rw20_pct2": {d: float(v) for d, v in zip(ordered_dates, d_mse_gain_rw_p2)},
                "mse_vs_exp_pct2": {d: float(v) for d, v in zip(ordered_dates, d_mse_gain_exp_p2)},
                "qlike_har": {d: float(v) for d, v in zip(ordered_dates, d_ql_har)},
                "qlike_rw20": {d: float(v) for d, v in zip(ordered_dates, d_ql_rw)},
                "qlike_exp": {d: float(v) for d, v in zip(ordered_dates, d_ql_exp)},
                "mse_har_pct2": {d: float(v) for d, v in zip(ordered_dates, d_mse_har_p2)},
                "mse_rw20_pct2": {d: float(v) for d, v in zip(ordered_dates, d_mse_rw_p2)},
                "mse_exp_pct2": {d: float(v) for d, v in zip(ordered_dates, d_mse_exp_p2)},
            }

            raw_cells.append(
                {
                    "hypothesis_key": hyp_key,
                    "universe": uni,
                    "horizon_bars": h,
                    "candidate_model_id": f"dr1_log_har_rv_h{h}",
                    "status": "EVALUATED",
                    "mre_qlike": mre_qlike,
                    "n_symbols": len(assets),
                    "n_folds": len(fold_summaries),
                    "n_oos_observations": int(rv_arr.size),
                    "n_oos_dates": n_oos_dates,
                    "zero_label_overlap": zero_overlap,
                    "effective_embargo_bars": embargo_bars,
                    "oos_positive_fold_ratio": oos_pos_fold_ratio,
                    "oos_positive_fold_vs_rw20_ratio": oos_pos_fold_vs_rw_ratio,
                    "metrics": {
                        "qlike_har": qlike_har,
                        "qlike_rw20": qlike_rw,
                        "qlike_expanding_mean": qlike_exp,
                        "qlike_const_null_252": qlike_const,
                        "pooled_qlike_gain_vs_rw20": qlike_rw - qlike_har,
                        "pooled_qlike_gain_vs_expanding_mean": qlike_exp - qlike_har,
                        "mean_daily_qlike_har": float(np.mean(d_ql_har)),
                        "mean_daily_qlike_rw20": float(np.mean(d_ql_rw)),
                        "mean_daily_qlike_expanding_mean": float(np.mean(d_ql_exp)),
                        "mean_daily_qlike_const_null_252": float(np.mean(d_ql_const)),
                        "mean_daily_qlike_gain_vs_rw20": mean_daily_ql_gain_rw,
                        "mean_daily_qlike_gain_vs_expanding_mean": mean_daily_ql_gain_exp,
                        "mean_daily_qlike_gain_vs_const_null_252": float(np.mean(d_ql_gain_const)),
                        "net_qlike_skill_min_vs_baselines": net_qlike_skill,
                        "mse_har": mse_har,
                        "mse_rw20": mse_rw,
                        "mse_expanding_mean": mse_exp,
                        "mse_const_null_252": mse_const,
                        "mse_gain_vs_rw20": mse_rw - mse_har,
                        "mse_gain_vs_expanding_mean": mse_exp - mse_har,
                        "mse_test_scale_factor": MSE_TEST_SCALE,
                        "mean_daily_mse_gain_vs_rw20_pct2": float(np.mean(d_mse_gain_rw_p2)),
                        "mean_daily_mse_gain_vs_expanding_mean_pct2": float(np.mean(d_mse_gain_exp_p2)),
                        "r2_oos_var_vs_rw20": r2_var_vs_rw,
                        "r2_oos_var_vs_expanding_mean": r2_var_vs_exp,
                        "r2_oos_var_vs_const_null_252": r2_var_vs_const,
                        "r2_oos_log_vs_rw20": r2_log_vs_rw,
                        "r2_oos_log_vs_expanding_mean": r2_log_vs_exp,
                        "r2_oos_log_vs_const_null_252": r2_log_vs_const,
                    },
                    "inference": {
                        "newey_west_lag": lag_h,
                        "newey_west_qlike_vs_rw20": {
                            "mean": nw_ql_rw.mean,
                            "se": nw_ql_rw.se,
                            "t_stat": nw_ql_rw.t_stat,
                            "p_value_greater": nw_ql_rw.p_value_greater,
                            "p_value_two_sided": nw_ql_rw.p_value_two_sided,
                        },
                        "newey_west_qlike_vs_expanding_mean": {
                            "mean": nw_ql_exp.mean,
                            "se": nw_ql_exp.se,
                            "t_stat": nw_ql_exp.t_stat,
                            "p_value_greater": nw_ql_exp.p_value_greater,
                            "p_value_two_sided": nw_ql_exp.p_value_two_sided,
                        },
                        "newey_west_mse_pct2_vs_rw20": {
                            "mean": nw_mse_rw.mean,
                            "se": nw_mse_rw.se,
                            "t_stat": nw_mse_rw.t_stat,
                            "p_value_greater": nw_mse_rw.p_value_greater,
                        },
                        "newey_west_mse_pct2_vs_expanding_mean": {
                            "mean": nw_mse_exp.mean,
                            "se": nw_mse_exp.se,
                            "t_stat": nw_mse_exp.t_stat,
                            "p_value_greater": nw_mse_exp.p_value_greater,
                        },
                        "clark_west_panel": {
                            "log_var_vs_rw20": _format_clark_west(cw_log_rw),
                            "log_var_vs_expanding_mean": _format_clark_west(cw_log_exp),
                            "log_var_vs_const_null_252": _format_clark_west(cw_log_const),
                            "var_pct2_vs_rw20": _format_clark_west(cw_var_rw),
                            "var_pct2_vs_expanding_mean": _format_clark_west(cw_var_exp),
                            "var_pct2_vs_const_null_252": _format_clark_west(cw_var_const),
                        },
                        "stationary_bootstrap_95ci": {
                            "n_boot": n_boot,
                            "effective_block_len": boot_h.effective_block_len,
                            "qlike_vs_rw20_se": se_b_ql_rw,
                            "qlike_vs_rw20_ci95": [ci_lo_ql_rw, ci_hi_ql_rw],
                            "qlike_vs_expanding_mean_se": se_b_ql_exp,
                            "qlike_vs_expanding_mean_ci95": [ci_lo_ql_exp, ci_hi_ql_exp],
                            "mse_pct2_vs_rw20_se": se_b_mse_rw,
                            "mse_pct2_vs_rw20_ci95": [ci_lo_mse_rw, ci_hi_mse_rw],
                            "mse_pct2_vs_expanding_mean_se": se_b_mse_exp,
                            "mse_pct2_vs_expanding_mean_ci95": [ci_lo_mse_exp, ci_hi_mse_exp],
                        },
                        "circular_shift_vs_rw20": {
                            "observed_stat": shift_vs_rw.observed_stat,
                            "null_mean": shift_vs_rw.null_mean,
                            "null_std": shift_vs_rw.null_std,
                            "p_value": shift_vs_rw.p_value,
                            "n_shifts": shift_vs_rw.n_shifts,
                            "min_shift": shift_vs_rw.min_shift,
                            "valid_shift_pool_size": shift_vs_rw.valid_shift_pool_size,
                        },
                        "circular_shift_neg_qlike": {
                            "observed_stat": shift_neg_ql.observed_stat,
                            "null_mean": shift_neg_ql.null_mean,
                            "null_std": shift_neg_ql.null_std,
                            "p_value": shift_neg_ql.p_value,
                            "n_shifts": shift_neg_ql.n_shifts,
                            "min_shift": shift_neg_ql.min_shift,
                        },
                        "spa_qlike_vs_rw20": spa_ql_rw,
                        "spa_qlike_vs_expanding_mean": spa_ql_exp,
                        "spa_mse_vs_rw20": spa_mse_rw,
                        "spa_mse_vs_expanding_mean": spa_mse_exp,
                    },
                    "prospective_power": {
                        "n_obs": power_res.n_obs,
                        "effective_n": power_res.effective_n,
                        "ex_ante_sigma_qlike_vs_rw20": power_res.sigma,
                        "ex_ante_sigma_qlike_vs_expanding_mean": ex_ante_sigma_exp,
                        "mre_qlike": power_res.mre,
                        "alpha_effective": power_res.alpha_effective,
                        "power_at_mre": power_res.power_at_mre,
                        "mde_at_target_power": power_res.mde_at_target_power,
                        "required_n_for_target_power": power_res.required_n_for_target_power,
                        "underpowered_block": power_res.underpowered_block,
                        "is_prospective_only": True,
                        "_raw_power_obj": power_res,
                    },
                    "mcs_95": {
                        "alpha": mcs_alpha,
                        "qlike": {
                            "included_names": list(mcs_ql.included_names),
                            "p_values": mcs_ql.p_values,
                        },
                        "mse_pct2": {
                            "included_names": list(mcs_mse.included_names),
                            "p_values": mcs_mse.p_values,
                        },
                    },
                    "folds": fold_summaries,
                }
            )

        # Auxiliary CSCV PBO (EXPERIMENT_ONLY_DIAGNOSTIC, is_chronological_simulation=False)
        common_u_dates = sorted(
            set.intersection(*(set(m.keys()) for m in uni_horizon_daily_ql_gain.values()))
        )
        if len(prereg.horizons) >= 2 and len(common_u_dates) >= 20:
            n_sub_h = 10 if len(common_u_dates) >= 40 else 4
            pbo_mat_h = np.column_stack(
                [
                    np.asarray([uni_horizon_daily_ql_gain[h][d] for d in common_u_dates], dtype=np.float64)
                    for h in prereg.horizons
                ]
            )
            pbo_h_res = pbo_cscv(pbo_mat_h, n_submatrices=n_sub_h, metric="mean")
            pbo_h_payload: dict[str, Any] = {
                "evaluated": True,
                "score_definition": "daily_qlike_gain_vs_rw20_higher_is_better",
                "metric": "mean",
                "pbo": pbo_h_res.pbo,
                "n_submatrices": pbo_h_res.n_submatrices,
                "n_combinations": pbo_h_res.n_combinations,
                "n_strategies": pbo_h_res.n_strategies,
                "is_oos_rank_correlation": pbo_h_res.is_oos_rank_correlation,
                "is_chronological_simulation": False,
                "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                "regime_tag": pbo_h_res.regime_tag,
            }
        else:
            pbo_h_payload = {
                "evaluated": False,
                "pbo": None,
                "is_chronological_simulation": False,
                "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                "regime_tag": "EXPERIMENT_ONLY_DIAGNOSTIC",
            }

        if uni_h5_daily_neg_ql_models is not None and len(uni_h5_daily_neg_ql_models["LOG_HAR_RV"]) >= 20:
            t_m = len(uni_h5_daily_neg_ql_models["LOG_HAR_RV"])
            n_sub_m = 10 if t_m >= 40 else 4
            pbo_mat_m = np.column_stack(
                [uni_h5_daily_neg_ql_models[m_name] for m_name in MODEL_NAMES_3]
            )
            pbo_m_res = pbo_cscv(pbo_mat_m, n_submatrices=n_sub_m, metric="mean")
            pbo_m_payload: dict[str, Any] = {
                "evaluated": True,
                "models": list(MODEL_NAMES_3),
                "score_definition": "neg_daily_qlike_higher_is_better",
                "metric": "mean",
                "pbo": pbo_m_res.pbo,
                "n_submatrices": pbo_m_res.n_submatrices,
                "n_combinations": pbo_m_res.n_combinations,
                "n_strategies": pbo_m_res.n_strategies,
                "is_oos_rank_correlation": pbo_m_res.is_oos_rank_correlation,
                "is_chronological_simulation": False,
                "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                "regime_tag": pbo_m_res.regime_tag,
            }
        else:
            pbo_m_payload = {
                "evaluated": False,
                "pbo": None,
                "is_chronological_simulation": False,
                "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                "regime_tag": "EXPERIMENT_ONLY_DIAGNOSTIC",
            }

        universe_diagnostics[uni] = {
            "status": "EVALUATED",
            "n_symbols": len(assets),
            "cpcv_diagnostic": cpcv_diag_summary,
            "pbo_cscv_horizons_diagnostic": pbo_h_payload,
            "pbo_cscv_models_h5_diagnostic": pbo_m_payload,
        }

    # 4. Joint Multiplicity Control across ALL evaluated (universe, horizon) hypotheses simultaneously
    eval_keys = [c["hypothesis_key"] for c in raw_cells if c["status"] == "EVALUATED"]

    if eval_keys:
        common_dates = sorted(
            set.intersection(*(set(daily_series_store[k]["dates"]) for k in eval_keys))
        )
        mat_ql_rw = np.column_stack(
            [
                np.asarray([daily_series_store[k]["qlike_vs_rw20"][d] for d in common_dates], dtype=np.float64)
                for k in eval_keys
            ]
        )
        mat_ql_exp = np.column_stack(
            [
                np.asarray([daily_series_store[k]["qlike_vs_exp"][d] for d in common_dates], dtype=np.float64)
                for k in eval_keys
            ]
        )
        mat_mse_rw = np.column_stack(
            [
                np.asarray([daily_series_store[k]["mse_vs_rw20_pct2"][d] for d in common_dates], dtype=np.float64)
                for k in eval_keys
            ]
        )
        mat_mse_exp = np.column_stack(
            [
                np.asarray([daily_series_store[k]["mse_vs_exp_pct2"][d] for d in common_dates], dtype=np.float64)
                for k in eval_keys
            ]
        )

        rw_ql_rw = romano_wolf_stepdown_pvals(
            mat_ql_rw, n_boot=n_boot, horizon_floor=max_h, seed=seed, names=eval_keys
        )
        rw_ql_exp = romano_wolf_stepdown_pvals(
            mat_ql_exp, n_boot=n_boot, horizon_floor=max_h, seed=seed, names=eval_keys
        )
        rw_mse_rw = romano_wolf_stepdown_pvals(
            mat_mse_rw, n_boot=n_boot, horizon_floor=max_h, seed=seed, names=eval_keys
        )
        rw_mse_exp = romano_wolf_stepdown_pvals(
            mat_mse_exp, n_boot=n_boot, horizon_floor=max_h, seed=seed, names=eval_keys
        )

        spa_joint_ql_rw = _safe_spa(mat_ql_rw, n_boot=n_boot, horizon_floor=max_h, seed=seed)
        spa_joint_ql_exp = _safe_spa(mat_ql_exp, n_boot=n_boot, horizon_floor=max_h, seed=seed)
        spa_joint_mse_rw = _safe_spa(mat_mse_rw, n_boot=n_boot, horizon_floor=max_h, seed=seed)
        spa_joint_mse_exp = _safe_spa(mat_mse_exp, n_boot=n_boot, horizon_floor=max_h, seed=seed)

        # Pooled-across-universes 95% MCS per horizon (H in {2,5,10,15}) across the 3 models
        mcs_by_horizon: dict[str, Any] = {}
        for h in prereg.horizons:
            h_keys = [k for k in eval_keys if k.endswith(f":H{h}")]
            if not h_keys:
                continue
            h_dates = sorted(
                set.intersection(*(set(daily_series_store[k]["dates"]) for k in h_keys))
            )
            if len(h_dates) < 4:
                continue
            avg_ql_har = np.mean(
                np.column_stack(
                    [[daily_series_store[k]["qlike_har"][d] for d in h_dates] for k in h_keys]
                ),
                axis=1,
            )
            avg_ql_rw = np.mean(
                np.column_stack(
                    [[daily_series_store[k]["qlike_rw20"][d] for d in h_dates] for k in h_keys]
                ),
                axis=1,
            )
            avg_ql_exp = np.mean(
                np.column_stack(
                    [[daily_series_store[k]["qlike_exp"][d] for d in h_dates] for k in h_keys]
                ),
                axis=1,
            )
            avg_mse_har = np.mean(
                np.column_stack(
                    [[daily_series_store[k]["mse_har_pct2"][d] for d in h_dates] for k in h_keys]
                ),
                axis=1,
            )
            avg_mse_rw = np.mean(
                np.column_stack(
                    [[daily_series_store[k]["mse_rw20_pct2"][d] for d in h_dates] for k in h_keys]
                ),
                axis=1,
            )
            avg_mse_exp = np.mean(
                np.column_stack(
                    [[daily_series_store[k]["mse_exp_pct2"][d] for d in h_dates] for k in h_keys]
                ),
                axis=1,
            )
            mcs_h_ql = model_confidence_set(
                np.column_stack([avg_ql_har, avg_ql_rw, avg_ql_exp]),
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=MODEL_NAMES_3,
            )
            mcs_h_mse = model_confidence_set(
                np.column_stack([avg_mse_har, avg_mse_rw, avg_mse_exp]),
                alpha=mcs_alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=MODEL_NAMES_3,
            )
            mcs_by_horizon[f"H{h}"] = {
                "horizon_bars": h,
                "alpha": mcs_alpha,
                "n_common_dates": len(h_dates),
                "universes_included": [k.split(":")[0] for k in h_keys],
                "qlike": {
                    "included_names": list(mcs_h_ql.included_names),
                    "p_values": mcs_h_ql.p_values,
                },
                "mse_pct2": {
                    "included_names": list(mcs_h_mse.included_names),
                    "p_values": mcs_h_mse.p_values,
                },
            }

        def _clean_rw_p(d_map: Mapping[str, float]) -> dict[str, float]:
            return {k: (1.0 if not math.isfinite(v) else float(v)) for k, v in d_map.items()}

        joint_summary: dict[str, Any] = {
            "n_hypotheses": len(eval_keys),
            "hypothesis_names": eval_keys,
            "n_common_oos_dates": len(common_dates),
            "n_boot": n_boot,
            "horizon_floor": max_h,
            "seed": seed,
            "romano_wolf_qlike_vs_rw20": {
                "raw_p_values": _clean_rw_p(rw_ql_rw.raw_p_values),
                "adjusted_p_values": _clean_rw_p(rw_ql_rw.adjusted_p_values),
                "observed_t_stats": rw_ql_rw.observed_t_stats,
                "ordered_names": list(rw_ql_rw.ordered_names),
            },
            "romano_wolf_qlike_vs_expanding_mean": {
                "raw_p_values": _clean_rw_p(rw_ql_exp.raw_p_values),
                "adjusted_p_values": _clean_rw_p(rw_ql_exp.adjusted_p_values),
                "observed_t_stats": rw_ql_exp.observed_t_stats,
                "ordered_names": list(rw_ql_exp.ordered_names),
            },
            "romano_wolf_mse_vs_rw20": {
                "raw_p_values": _clean_rw_p(rw_mse_rw.raw_p_values),
                "adjusted_p_values": _clean_rw_p(rw_mse_rw.adjusted_p_values),
                "observed_t_stats": rw_mse_rw.observed_t_stats,
                "ordered_names": list(rw_mse_rw.ordered_names),
            },
            "romano_wolf_mse_vs_expanding_mean": {
                "raw_p_values": _clean_rw_p(rw_mse_exp.raw_p_values),
                "adjusted_p_values": _clean_rw_p(rw_mse_exp.adjusted_p_values),
                "observed_t_stats": rw_mse_exp.observed_t_stats,
                "ordered_names": list(rw_mse_exp.ordered_names),
            },
            "spa_joint_qlike_vs_rw20": spa_joint_ql_rw,
            "spa_joint_qlike_vs_expanding_mean": spa_joint_ql_exp,
            "spa_joint_mse_vs_rw20": spa_joint_mse_rw,
            "spa_joint_mse_vs_expanding_mean": spa_joint_mse_exp,
            "mcs_95_by_horizon_pooled": mcs_by_horizon,
        }
    else:
        joint_summary = {
            "n_hypotheses": 0,
            "hypothesis_names": [],
            "n_common_oos_dates": 0,
            "n_boot": n_boot,
            "horizon_floor": max_h,
            "seed": seed,
        }

    # 5. Descriptive Audits: Causal Cones (H in {2,5,10,15,21,60}) & Real ORATS IV30 VRP
    cones_audit = _compute_cones_descriptive_audit(
        dataset,
        universes=prereg.universe_partitions,
        cached_cones=cached_cones,
        cached_daily_cc=cached_daily_cc,
        cone_horizons=cone_horizons,
        eps=eps,
    )
    vrp_audit = _compute_vrp_descriptive_audit(
        dataset,
        universes=prereg.universe_partitions,
        har_horizons=prereg.horizons,
        oos_vrp_records=oos_vrp_records,
        oos_dates_by_uni=oos_dates_by_uni,
        cached_cones=cached_cones,
        cached_daily_cc=cached_daily_cc,
        cone_horizons=cone_horizons,
        eps=eps,
    )

    # 6. Per-cell & Global Reproducible Decisions + ExperimentRegistry ledger
    final_cells: list[dict[str, Any]] = []
    evaluated_decisions: list[ReproducibleDecision] = []

    with ExperimentRegistry(registry_path) as registry:
        registry.register_manifest(manifest)

        for cell in raw_cells:
            if cell["status"] != "EVALUATED":
                final_cells.append(cell)
                continue

            h_key = cell["hypothesis_key"]
            uni_c = cell["universe"]
            h_c = int(cell["horizon_bars"])
            cell_manifest = _build_cell_manifest(manifest, universe=uni_c, horizon_bars=h_c)
            pwr_obj = cell["prospective_power"].pop("_raw_power_obj")

            p_rw_ql_rw = float(joint_summary["romano_wolf_qlike_vs_rw20"]["adjusted_p_values"][h_key])
            p_rw_ql_exp = float(
                joint_summary["romano_wolf_qlike_vs_expanding_mean"]["adjusted_p_values"][h_key]
            )
            p_rw_mse_rw = float(joint_summary["romano_wolf_mse_vs_rw20"]["adjusted_p_values"][h_key])
            p_rw_mse_exp = float(
                joint_summary["romano_wolf_mse_vs_expanding_mean"]["adjusted_p_values"][h_key]
            )

            p_spa_ql_rw = float(cell["inference"]["spa_qlike_vs_rw20"]["p_consistent"])
            p_spa_ql_exp = float(cell["inference"]["spa_qlike_vs_expanding_mean"]["p_consistent"])
            p_shift = float(cell["inference"]["circular_shift_vs_rw20"]["p_value"])
            p_cw_const = cell["inference"]["clark_west_panel"]["log_var_vs_const_null_252"][
                "p_value_one_sided"
            ]

            cell["inference"]["p_romano_wolf_qlike_vs_rw20"] = p_rw_ql_rw
            cell["inference"]["p_romano_wolf_qlike_vs_expanding_mean"] = p_rw_ql_exp
            cell["inference"]["p_romano_wolf_mse_vs_rw20"] = p_rw_mse_rw
            cell["inference"]["p_romano_wolf_mse_vs_expanding_mean"] = p_rw_mse_exp

            p_components = [p_rw_ql_rw, p_rw_ql_exp, p_spa_ql_rw, p_spa_ql_exp, p_shift]
            if p_cw_const is not None and math.isfinite(float(p_cw_const)):
                p_components.append(float(p_cw_const))
            joint_fwer_p = max(p_components)

            in_mcs_ql = "LOG_HAR_RV" in cell["mcs_95"]["qlike"]["included_names"]
            eff_fwer_for_gate = joint_fwer_p if in_mcs_ql else max(joint_fwer_p, 1.0)
            cell["inference"]["joint_fwer_p_value"] = joint_fwer_p
            cell["mcs_95"]["har_included_in_qlike_mcs"] = in_mcs_ql

            net_skill = float(cell["metrics"]["net_qlike_skill_min_vs_baselines"])
            rep_dec = propose_reproducible_decision(
                manifest=cell_manifest,
                fwer_p_value=eff_fwer_for_gate,
                effect_size=net_skill,
                alpha=alpha,
                min_effect_size=mre_qlike,
                power_result=pwr_obj,
                pit_valid=all_pit_valid and bool(cell["zero_label_overlap"]),
                dag_valid=dag_report.valid,
                truncation_passed=all_trunc_ok,
                oos_positive_fold_ratio=float(cell["oos_positive_fold_ratio"]),
                min_oos_positive_fold_ratio=min_wf_ratio,
            )
            evaluated_decisions.append(rep_dec)
            cell_res = _map_decision_to_resolution(rep_dec.decision)
            extra_reasons = list(rep_dec.reasons)
            if not in_mcs_ql and "HAR_EXCLUDED_FROM_95PCT_QLIKE_MCS" not in extra_reasons:
                extra_reasons.append("HAR_EXCLUDED_FROM_95PCT_QLIKE_MCS")
            if float(cell["metrics"]["mean_daily_qlike_gain_vs_rw20"]) <= 0.0:
                extra_reasons.append("QLIKE_NOT_BETTER_THAN_CAUSAL_RW20")
            if float(cell["metrics"]["mean_daily_qlike_gain_vs_expanding_mean"]) <= 0.0:
                extra_reasons.append("QLIKE_NOT_BETTER_THAN_EXPANDING_MEAN_VAR")

            cell["decision"] = rep_dec.decision
            cell["resolution"] = cell_res
            cell["implement_authorized"] = rep_dec.implement_authorized
            cell["decision_reasons"] = extra_reasons
            cell["decision_sha256"] = rep_dec.decision_sha256
            final_cells.append(cell)

        # Global decision across the evaluated family
        if not (all_pit_valid and dag_report.valid and all_trunc_ok):
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=None,
                effect_size=None,
                alpha=alpha,
                pit_valid=all_pit_valid,
                dag_valid=dag_report.valid,
                truncation_passed=all_trunc_ok,
            )
        elif not evaluated_decisions:
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=None,
                effect_size=None,
                alpha=alpha,
            )
        elif any(d.implement_authorized for d in evaluated_decisions):
            best_cell = max(
                (c for c in final_cells if c.get("implement_authorized")),
                key=lambda c: float(c["metrics"]["net_qlike_skill_min_vs_baselines"]),
            )
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=float(best_cell["inference"]["joint_fwer_p_value"]),
                effect_size=float(best_cell["metrics"]["net_qlike_skill_min_vs_baselines"]),
                alpha=alpha,
                min_effect_size=mre_qlike,
                pit_valid=True,
                dag_valid=True,
                truncation_passed=True,
                oos_positive_fold_ratio=float(best_cell["oos_positive_fold_ratio"]),
                min_oos_positive_fold_ratio=min_wf_ratio,
            )
        elif all(d.decision == "BLOCKED_UNDERPOWERED" for d in evaluated_decisions):
            ref_cell = next((c for c in final_cells if c["status"] == "EVALUATED"), final_cells[0])
            pwr_stub = prospective_power_and_mde(
                n_obs=max(2, int(ref_cell["prospective_power"]["n_obs"])),
                sigma=float(ref_cell["prospective_power"]["ex_ante_sigma_qlike_vs_rw20"]),
                mre=mre_qlike,
                alpha=alpha,
                target_power=target_power,
                min_power_gate=min_power_gate,
                n_hypotheses=n_joint_hypotheses,
                effective_n_multiplier=float(ref_cell["horizon_bars"]),
            )
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=1.0,
                effect_size=float(ref_cell["metrics"]["net_qlike_skill_min_vs_baselines"]),
                alpha=alpha,
                min_effect_size=mre_qlike,
                power_result=pwr_stub,
                pit_valid=True,
                dag_valid=True,
                truncation_passed=True,
            )
        else:
            powered_eval = [
                c
                for c in final_cells
                if c["status"] == "EVALUATED" and not c["prospective_power"]["underpowered_block"]
            ]
            best_eval = (
                max(
                    powered_eval,
                    key=lambda c: float(c["metrics"]["net_qlike_skill_min_vs_baselines"]),
                )
                if powered_eval
                else next(c for c in final_cells if c["status"] == "EVALUATED")
            )
            best_eval_p = (
                float(best_eval["inference"]["joint_fwer_p_value"])
                if best_eval["mcs_95"]["har_included_in_qlike_mcs"]
                else 1.0
            )
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=best_eval_p,
                effect_size=float(best_eval["metrics"]["net_qlike_skill_min_vs_baselines"]),
                alpha=alpha,
                min_effect_size=mre_qlike,
                pit_valid=True,
                dag_valid=True,
                truncation_passed=True,
                oos_positive_fold_ratio=float(best_eval["oos_positive_fold_ratio"]),
                min_oos_positive_fold_ratio=min_wf_ratio,
            )

        global_resolution = _map_decision_to_resolution(global_rep.decision)
        trial_num = registry.total_trials_count(experiment_id=manifest.experiment_id) + 1
        master_trial_id = f"{manifest.experiment_id}:trial:{trial_num:04d}"

        authorized_cells = [c["hypothesis_key"] for c in final_cells if c.get("implement_authorized")]
        trial_rec = registry.record_trial(
            manifest,
            trial_id=master_trial_id,
            status=_map_decision_to_trial_status(global_rep.decision),
            metrics={
                "global_decision": global_rep.decision,
                "global_resolution": global_resolution,
                "n_evaluated_cells": len(eval_keys),
                "authorized_cells": authorized_cells,
                "data_snapshot_sha256": dataset.audit_summary.data_snapshot_sha256,
            },
            used_sealed_holdout=allow_holdout,
            error_message=None if global_rep.implement_authorized else ";".join(global_rep.reasons),
            recorded_at_utc=manifest.created_at_utc,
        )
        holdout_consumed_after = registry.is_holdout_consumed(manifest.holdout_key)

    dataset_audit_public = dict(dataset.audit_summary.to_strict_json_dict())
    dataset_audit_public.pop("data_root_resolved", None)

    core_report_payload: dict[str, Any] = sanitize_strict_json(
        {
            "schema_version": "dr1_empirical_v1",
            "owner_engine": prereg.owner_engine,
            "experiment_id": manifest.experiment_id,
            "phase": manifest.phase,
            "manifest_sha256": prereg.manifest_sha256,
            "envelope_sha256": prereg.envelope_sha256,
            "code_git_commit_sha": prereg.code_git_commit_sha,
            "trial_id": trial_rec.trial_id,
            "used_sealed_holdout": allow_holdout,
            "is_holdout_consumed": holdout_consumed_after,
            "nominal_alpha": alpha,
            "target_power": target_power,
            "minimum_relevant_effect": mre_qlike,
            "minimum_relevant_effect_rationale": prereg.minimum_relevant_effect_rationale,
            "train_window": list(manifest.train_window),
            "validation_window": list(manifest.validation_window),
            "sealed_holdout": list(manifest.sealed_holdout),
            "pit_valid": all_pit_valid,
            "dag_valid": dag_report.valid,
            "dataset_audit": dataset_audit_public,
            "causal_truncation_audit": trunc_audit,
            "cells": final_cells,
            "joint_multiplicity": joint_summary,
            "universe_diagnostics": universe_diagnostics,
            "spy_single_asset_clark_west_audit": spy_direct_cw_audit,
            "causal_cones_audit": cones_audit,
            "vrp_audit": vrp_audit,
            "global_decision": {
                "decision": global_rep.decision,
                "resolution": global_resolution,
                "implement_authorized": global_rep.implement_authorized,
                "authorized_cells": authorized_cells,
                "reasons": list(global_rep.reasons),
                "decision_sha256": global_rep.decision_sha256,
            },
            "governance": dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        }
    )

    report_sha = compute_report_sha256(core_report_payload)
    full_report: dict[str, Any] = dict(core_report_payload)
    full_report["report_sha256"] = report_sha

    out_dir = Path(report_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / "dr1_empirical_v1_report.json"
    md_path = out_dir / "dr1_empirical_v1_report.md"

    json_text = json.dumps(full_report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    json_path.write_text(json_text, encoding="utf-8")
    md_path.write_text(_render_markdown_report(full_report), encoding="utf-8")

    return full_report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run pre-registered confirmatory DR-1 empirical validation on local PIT data."
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        required=True,
        help="Path to frozen dr1_empirical_v1_manifest.json",
    )
    parser.add_argument(
        "--report-dir",
        type=Path,
        required=True,
        help="Output directory for dr1_empirical_v1_report.json and .md",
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
        help="ExperimentRegistry DuckDB/SQLite path (default ':memory:' to avoid dirtying repo)",
    )
    parser.add_argument(
        "--symbols",
        type=str,
        default=None,
        help="Optional comma-separated ticker subset for deterministic smoke checks",
    )
    parser.add_argument(
        "--n-boot",
        type=int,
        default=None,
        help="Optional bootstrap replicate override for fast deterministic tests",
    )
    parser.add_argument(
        "--allow-small-sample-test-splits",
        action="store_true",
        help="Allow shrunk walk-forward windows strictly for tiny synthetic/subset smoke tests",
    )
    args = parser.parse_args(argv)

    syms = [s.strip().upper() for s in args.symbols.split(",") if s.strip()] if args.symbols else None
    report = run_empirical_validation(
        manifest_path=args.manifest,
        report_dir=args.report_dir,
        data_root=args.data_root,
        registry_path=args.registry_path,
        symbols_filter=syms,
        n_boot_override=args.n_boot,
        allow_small_sample_test_splits=bool(args.allow_small_sample_test_splits),
    )
    g = report["global_decision"]
    print(
        f"[DR-1 CONFIRMATORY] experiment={report['experiment_id']} "
        f"decision={g['decision']} resolution={g['resolution']} "
        f"implement_authorized={g['implement_authorized']} "
        f"report_sha256={report['report_sha256']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
