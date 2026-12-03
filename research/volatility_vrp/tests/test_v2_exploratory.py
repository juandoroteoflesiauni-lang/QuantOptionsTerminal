"""F3-6 Comprehensive Tests for DR-1 v2 Exploratory Log-HAR-IV Research.

Covers all mandatory verification domains:
1. Exploratory manifest schema (20 ExperimentManifest fields), DR-1 ownership,
   dual SHA-256 seals (`manifest_sha256` + `envelope_sha256`), and tamper detection.
2. Sealed holdout barrier under `phase="EXPLORATORY"` (`0` holdout rows across
   OHLCV, corporate-action splits, and ORATS IV30; `allow_holdout=True` blocked).
3. Exact causal prefix truncation & future perturbation (`max_abs_diff == 0.0`)
   perturbing BOTH future OHLCV and future ORATS IV30 (jumps, tiny values, None/NaN)
   on real symbols (`SPY`, `GGAL`, `SIVB`) and synthetic series across all 5
   Log-HAR-IV candidates (`v2a..v2e`), `ORATS_IV30_CALIBRATED`, and `ORATS_IV30_RAW`
   for `H in {2, 5, 10, 15}`, plus strict input immutability.
4. Independent NumPy reference verification (tolerance `1e-9`) of unpenalized-intercept
   Ridge (`lambda = 1e-4` and `1.0`), `duan_smearing` vs `jensen_gaussian` on heavy-tailed
   residuals, `rolling_252` vs `expanding` windows, `ORATS_IV30_RAW` / `ORATS_IV30_CALIBRATED`,
   and strict missing/invalid IV30 exclusion with zero NaN-hiding fallbacks.
5. Deterministic reproducibility on a real-symbol subset and full integrity audit of
   on-disk `dr1_v2_exploratory_report.{json,md}` (strict JSON, self-hash, zero holdout
   bars, causal audit >= 10 symbols, p-value floor `1/(B+1) <= p <= 1.0`, zero local paths).
"""

from __future__ import annotations

import copy
import json
import math
from pathlib import Path
import re
from typing import Any, Mapping, Sequence

import numpy as np
import pytest

from validation_harness import (
    REQUIRED_MANIFEST_FIELDS,
    ExperimentManifest,
    HoldoutBarrierBreachError,
    ManifestValidationError,
    causal_replay_and_truncation_test,
    compute_report_sha256,
)

from volatility_vrp.dataset_loader import (
    DEFAULT_MAX_IV_STALENESS_SESSIONS,
    assert_bars_respect_holdout_barrier,
    default_oracle_data_root,
    load_dr1_empirical_manifest,
    load_pit_volatility_dataset,
    seal_dr1_manifest_envelope,
)
from volatility_vrp.engine import VOLATILITY_EXPERIMENTAL_GOVERNANCE_META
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
    solve_ridge_linear_system,
)
from volatility_vrp.run_v2_exploratory import run_v2_exploratory

VRP_ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = VRP_ROOT / "manifests" / "dr1_v2_exploratory_manifest.json"
REPORT_JSON_PATH = VRP_ROOT / "reports" / "dr1_v2_exploratory_report.json"
REPORT_MD_PATH = VRP_ROOT / "reports" / "dr1_v2_exploratory_report.md"

EXPECTED_CANDIDATE_IDS: tuple[str, ...] = (
    "v2a_har_iv_roll252_jensen",
    "v2b_har_iv_exp_jensen",
    "v2c_har_iv_exp_duan",
    "v2d_har_iv_exp_duan_ridge1",
    "v2e_har_iv_roll252_duan_ridge1",
)
EXPECTED_BASELINE_IDS: tuple[str, ...] = (
    "CAUSAL_RW20",
    "EXPANDING_MEAN_VAR",
    "V1_LOG_HAR_RV_ROLL252",
    "ORATS_IV30_RAW",
    "ORATS_IV30_CALIBRATED",
)
EXPECTED_FEATURE_IDS: tuple[str, ...] = (
    "gk_with_overnight_var_1d",
    "gk_with_overnight_var_5d",
    "gk_with_overnight_var_22d",
    "orats_iv30_daily_var_pit",
)
EXPECTED_HORIZONS: tuple[int, ...] = (2, 5, 10, 15)
REQUIRED_CAUSAL_AUDIT_SYMBOLS: frozenset[str] = frozenset(
    {"SPY", "QQQ", "NVDA", "GGAL", "MELI", "SIVB", "TWTR", "ATVI"}
)

# Blocks secrets and any absolute local filesystem paths (Windows drive paths & Unix home dirs)
# while avoiding false positives on URLs such as https://...
SECRET_AND_LOCAL_PATH_RE = re.compile(
    r"(?:api[_-]?key|secret|password|bearer\s+[a-z0-9]|(?<![a-z0-9_])[a-z]:[\\/]|/home/|/users/)",
    re.IGNORECASE,
)

_GK_COEFF = 2.0 * math.log(2.0) - 1.0
_TRADING_DAYS_PER_YEAR = 252.0


def _strict_no_nan_constant(token: str) -> Any:
    raise AssertionError(f"Non-finite token found in JSON artifact: {token!r}")


def _build_resigned_envelope(raw_json: dict[str, Any], *, resign_manifest: bool = False) -> dict[str, Any]:
    """Rebuild DR-1 envelope seals cleanly for tamper-detection tests."""
    env = copy.deepcopy(raw_json)
    env.pop("envelope_sha256", None)
    if resign_manifest:
        env.pop("manifest_sha256", None)
        core = {k: env[k] for k in REQUIRED_MANIFEST_FIELDS}
        manifest = ExperimentManifest.from_dict(core)
        env["manifest_sha256"] = manifest.canonical_sha256()
    env["envelope_sha256"] = compute_report_sha256(env)
    return env


def _generate_synthetic_heavy_tailed_ohlcv_iv30(
    n_bars: int = 360,
    seed: int = 20261202,
) -> tuple[list[dict[str, Any]], list[float]]:
    """Generate a deterministic valid OHLCV + ORATS IV30 series with heavy-tailed volatility shocks.

    Heavy-tailed positive log-variance spikes intentionally separate Duan smearing
    ``mean(exp(e_i))`` from Gaussian Jensen ``exp(0.5 * sigma2)`` while remaining
    well below float64 overflow.
    """
    rng = np.random.default_rng(seed)
    base_ts = 1_610_744_400  # 2021-01-15T21:00:00Z (UTC seconds)
    day_sec = 86_400

    bars: list[dict[str, Any]] = []
    iv30_ann: list[float] = []
    prev_close = 100.0
    latent_log_vol = math.log(0.22)

    for i in range(n_bars):
        # Persistent stochastic volatility with occasional asymmetric heavy jumps
        jump = 0.0
        if i % 37 == 19:
            jump = 0.95
        elif i % 53 == 11:
            jump = 0.70
        elif i % 29 == 7:
            jump = -0.30

        latent_log_vol = (
            0.86 * latent_log_vol
            + 0.14 * math.log(0.22)
            + 0.12 * float(rng.normal())
            + jump
        )
        # Keep annualized vol bounded in a realistic stress range [0.07, 1.30]
        latent_log_vol = max(math.log(0.07), min(math.log(1.30), latent_log_vol))
        daily_sigma = math.exp(latent_log_vol) / math.sqrt(_TRADING_DAYS_PER_YEAR)

        # Overnight gap + intraday return with heavy-tailed student-t shocks
        on_ret = 0.45 * daily_sigma * float(rng.standard_t(df=4))
        cc_intraday = 0.85 * daily_sigma * float(rng.standard_t(df=4))
        # Clamp extreme log returns so prices stay strictly positive and well-conditioned
        on_ret = max(-0.18, min(0.18, on_ret))
        cc_intraday = max(-0.18, min(0.18, cc_intraday))

        open_px = prev_close * math.exp(on_ret)
        close_px = open_px * math.exp(cc_intraday)
        wick_up = abs(float(rng.normal(0.0, 0.55 * daily_sigma))) + 0.0015
        wick_dn = abs(float(rng.normal(0.0, 0.55 * daily_sigma))) + 0.0015
        high_px = max(open_px, close_px) * math.exp(min(0.15, wick_up))
        low_px = min(open_px, close_px) * math.exp(-min(0.15, wick_dn))

        # Noisy forward-looking-correlated PIT IV30 (strictly positive annualized decimal)
        iv_val = float(
            max(
                0.06,
                min(
                    1.50,
                    math.exp(latent_log_vol) * (1.08 + 0.06 * float(rng.normal())),
                ),
            )
        )

        bars.append(
            {
                "timestampUtcSec": base_ts + i * day_sec,
                "open": float(open_px),
                "high": float(high_px),
                "low": float(low_px),
                "close": float(close_px),
                "volume": float(1_000_000.0 + (i % 17) * 25_000.0),
                "iv30": iv_val,
            }
        )
        iv30_ann.append(iv_val)
        prev_close = close_px

    return bars, iv30_ann


def _is_valid_iv30_ref(val: Any) -> bool:
    if val is None or isinstance(val, bool):
        return False
    try:
        f = float(val)
    except (TypeError, ValueError):
        return False
    return math.isfinite(f) and f > 0.0


def _independent_ref_gk_and_cc(bars: Sequence[Mapping[str, Any]]) -> tuple[np.ndarray, np.ndarray]:
    """Independent explicit implementation of daily GK+overnight and CC squared-return variance."""
    n = len(bars)
    gk_on = np.full(n, np.nan, dtype=np.float64)
    cc_sq = np.full(n, np.nan, dtype=np.float64)
    for t in range(1, n):
        prev_c = float(bars[t - 1]["close"])
        o = float(bars[t]["open"])
        h = float(bars[t]["high"])
        l = float(bars[t]["low"])
        c = float(bars[t]["close"])
        log_hl = math.log(h / l)
        log_co = math.log(c / o)
        log_on = math.log(o / prev_c)
        log_cc = math.log(c / prev_c)
        gk_intraday = 0.5 * log_hl * log_hl - _GK_COEFF * log_co * log_co
        gk_on[t] = log_on * log_on + gk_intraday
        cc_sq[t] = log_cc * log_cc
    return gk_on, cc_sq


def _independent_ref_har_iv_at_index(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None],
    *,
    t: int,
    horizon_bars: int,
    window_mode: str,
    ridge_lambda: float,
    retransformation: str,
    train_window: int = 252,
    min_fit_observations: int = 60,
    eps: float = 1e-10,
) -> dict[str, Any]:
    """Independent NumPy reference for Log-HAR-IV at a single bar index ``t``."""
    gk_on, cc_sq = _independent_ref_gk_and_cc(bars)
    n = len(bars)
    assert 0 <= t < n

    def _regressors_at(idx: int) -> tuple[float, float, float, float] | None:
        if idx < 22:
            return None
        v_d = gk_on[idx]
        v_w_slice = gk_on[idx - 4 : idx + 1]
        v_m_slice = gk_on[idx - 21 : idx + 1]
        if not (np.isfinite(v_d) and v_d >= 0.0):
            return None
        if not (np.all(np.isfinite(v_w_slice)) and np.all(v_w_slice >= 0.0)):
            return None
        if not (np.all(np.isfinite(v_m_slice)) and np.all(v_m_slice >= 0.0)):
            return None
        iv_raw = iv30_ann[idx]
        if not _is_valid_iv30_ref(iv_raw):
            return None
        iv_val = float(iv_raw)  # type: ignore[arg-type]
        x_d = math.log(float(v_d) + eps)
        x_w = math.log(float(np.mean(v_w_slice)) + eps)
        x_m = math.log(float(np.mean(v_m_slice)) + eps)
        x_iv = math.log((iv_val * iv_val) / _TRADING_DAYS_PER_YEAR + eps)
        return (x_d, x_w, x_m, x_iv)

    # Strictly causal resolved fit pairs s <= t - H
    rows_x: list[list[float]] = []
    rows_y: list[float] = []
    for s in range(0, t - horizon_bars + 1):
        reg = _regressors_at(s)
        if reg is None:
            continue
        fut_cc = cc_sq[s + 1 : s + horizon_bars + 1]
        if len(fut_cc) != horizon_bars or not (np.all(np.isfinite(fut_cc)) and np.all(fut_cc >= 0.0)):
            continue
        y_s = math.log(float(np.mean(fut_cc)) + eps)
        rows_x.append([1.0, reg[0], reg[1], reg[2], reg[3]])
        rows_y.append(y_s)

    if window_mode == "rolling_252" and len(rows_x) > train_window:
        rows_x = rows_x[-train_window:]
        rows_y = rows_y[-train_window:]
    elif window_mode not in ("rolling_252", "expanding"):
        raise ValueError(f"Unexpected window_mode: {window_mode}")

    curr_reg = _regressors_at(t)
    n_fit = len(rows_x)
    if curr_reg is None or n_fit < min_fit_observations:
        return {"status": "ABSTAIN", "fit_observations": n_fit}

    X = np.asarray(rows_x, dtype=np.float64)
    y = np.asarray(rows_y, dtype=np.float64)
    # Explicit (X^T X + diag(0, lam, lam, lam, lam)) beta = X^T y (unpenalized intercept!)
    penalty = np.diag([0.0, ridge_lambda, ridge_lambda, ridge_lambda, ridge_lambda])
    beta = np.linalg.solve(X.T @ X + penalty, X.T @ y)

    y_hat_fit = X @ beta
    resid = y - y_hat_fit
    sigma2_resid = float(np.sum(resid * resid) / float(n_fit - 5))

    x_t = np.asarray([1.0, curr_reg[0], curr_reg[1], curr_reg[2], curr_reg[3]], dtype=np.float64)
    y_hat_t = float(x_t @ beta)

    if retransformation == "jensen_gaussian":
        smear = math.exp(0.5 * sigma2_resid)
        var_hat = max(eps, math.exp(y_hat_t + 0.5 * sigma2_resid) - eps)
    elif retransformation == "duan_smearing":
        smear = float(np.mean(np.exp(resid)))
        var_hat = max(eps, math.exp(y_hat_t) * smear - eps)
    else:
        raise ValueError(f"Unexpected retransformation: {retransformation}")

    return {
        "status": "OK",
        "fit_observations": n_fit,
        "coefficients": tuple(float(v) for v in beta),
        "log_forecast_var": y_hat_t,
        "residual_var": sigma2_resid,
        "smearing_factor": smear,
        "forecast_daily_var": var_hat,
        "forecast_ann_vol": math.sqrt(_TRADING_DAYS_PER_YEAR * var_hat),
    }


def _independent_ref_orats_calibrated_at_index(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None],
    *,
    t: int,
    horizon_bars: int,
    min_fit_observations: int = 60,
    ridge_lambda: float = 1e-4,
    eps: float = 1e-10,
) -> dict[str, Any]:
    """Independent NumPy reference for causal expanding ORATS_IV30_CALIBRATED (2x2 ridge + Duan)."""
    _, cc_sq = _independent_ref_gk_and_cc(bars)
    rows_x: list[list[float]] = []
    rows_y: list[float] = []
    for s in range(0, t - horizon_bars + 1):
        iv_raw = iv30_ann[s]
        if not _is_valid_iv30_ref(iv_raw):
            continue
        fut_cc = cc_sq[s + 1 : s + horizon_bars + 1]
        if len(fut_cc) != horizon_bars or not (np.all(np.isfinite(fut_cc)) and np.all(fut_cc >= 0.0)):
            continue
        iv_val = float(iv_raw)  # type: ignore[arg-type]
        x_iv = math.log((iv_val * iv_val) / _TRADING_DAYS_PER_YEAR + eps)
        y_s = math.log(float(np.mean(fut_cc)) + eps)
        rows_x.append([1.0, x_iv])
        rows_y.append(y_s)

    n_fit = len(rows_x)
    if not _is_valid_iv30_ref(iv30_ann[t]) or n_fit < min_fit_observations:
        return {"status": "ABSTAIN", "fit_observations": n_fit}

    X = np.asarray(rows_x, dtype=np.float64)
    y = np.asarray(rows_y, dtype=np.float64)
    penalty = np.diag([0.0, ridge_lambda])
    beta = np.linalg.solve(X.T @ X + penalty, X.T @ y)

    resid = y - (X @ beta)
    sigma2_resid = float(np.sum(resid * resid) / float(n_fit - 2))
    smear = float(np.mean(np.exp(resid)))

    iv_t = float(iv30_ann[t])  # type: ignore[arg-type]
    x_iv_t = math.log((iv_t * iv_t) / _TRADING_DAYS_PER_YEAR + eps)
    y_hat_t = float(beta[0] + beta[1] * x_iv_t)
    var_hat = max(eps, math.exp(y_hat_t) * smear - eps)

    return {
        "status": "OK",
        "fit_observations": n_fit,
        "coefficients": tuple(float(v) for v in beta),
        "log_forecast_var": y_hat_t,
        "residual_var": sigma2_resid,
        "smearing_factor": smear,
        "forecast_daily_var": var_hat,
        "forecast_ann_vol": math.sqrt(_TRADING_DAYS_PER_YEAR * var_hat),
    }


def _collect_recursive_pvalues(obj: Any, path: str = "") -> list[tuple[str, float]]:
    """Recursively locate resampling/multiplicity p-values anywhere in a report JSON tree."""
    found: list[tuple[str, float]] = []
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            k_str = str(k)
            k_low = k_str.lower()
            child_path = f"{path}.{k_str}" if path else k_str
            # Explicit scalar resampling/multiplicity p-value keys (exclude analytical normal/t p-values)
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
                "p_romano_wolf",
                "p_romano_wolf_60",
                "p_romano_wolf_60_raw",
                "p_romano_wolf_60_mse",
                "p_raw",
                "p_adjusted",
            ):
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    found.append((child_path, float(v)))
            elif k_low in ("p_value", "p_value_greater") and any(
                tag in path.lower()
                for tag in ("bootstrap", "circular_shift", "spa", "mcs", "romano_wolf")
            ):
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    found.append((child_path, float(v)))
            elif k_low in ("raw_p_values", "adjusted_p_values", "p_values") and isinstance(v, Mapping):
                for sub_k, sub_v in v.items():
                    if isinstance(sub_v, (int, float)) and not isinstance(sub_v, bool):
                        found.append((f"{child_path}[{sub_k}]", float(sub_v)))
            else:
                found.extend(_collect_recursive_pvalues(v, child_path))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            found.extend(_collect_recursive_pvalues(item, f"{path}[{idx}]"))
    return found


def _assert_no_local_paths_or_secrets(text: str, label: str) -> None:
    lower = text.lower()
    assert "c:\\dev" not in lower, f"Found C:\\dev absolute path in {label}"
    assert "c:/dev" not in lower, f"Found C:/dev absolute path in {label}"
    match = SECRET_AND_LOCAL_PATH_RE.search(text)
    assert match is None, f"Forbidden secret or local path {match.group(0)!r} found in {label}"


# ---------------------------------------------------------------------------
# 1. Exploratory Manifest Schema & Dual Seals
# ---------------------------------------------------------------------------


def test_exploratory_manifest_schema_dual_seals_and_tamper_detection(tmp_path: Path) -> None:
    """Verify dr1_v2_exploratory_manifest.json satisfies 20 DR-7 fields, EXPLORATORY phase,
    exact v2 candidate/feature specs, dual SHA-256 seals, and tamper rejection."""
    assert MANIFEST_PATH.is_file(), f"Missing DR-1 v2 exploratory manifest at {MANIFEST_PATH}"

    raw_text = MANIFEST_PATH.read_text(encoding="utf-8")
    raw_json = json.loads(raw_text, parse_constant=_strict_no_nan_constant)
    dumped = json.dumps(raw_json, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped and "Infinity" not in dumped
    _assert_no_local_paths_or_secrets(raw_text, "dr1_v2_exploratory_manifest.json")

    prereg = load_dr1_empirical_manifest(MANIFEST_PATH, require_seals=True)
    assert prereg.owner_engine == "DR-1"
    assert prereg.manifest.phase == "EXPLORATORY"
    assert prereg.manifest.experiment_id == "dr1_v2_log_har_iv_exploratory"

    # All 20 mandatory ExperimentManifest fields
    canonical_dict = prereg.manifest.to_canonical_dict()
    assert set(canonical_dict.keys()) == set(REQUIRED_MANIFEST_FIELDS)
    assert len(canonical_dict) == 20

    # Exact 5 candidate models & features including PIT ORATS IV30
    assert prereg.candidate_model_ids == EXPECTED_CANDIDATE_IDS
    assert len(prereg.candidate_model_ids) == 5
    assert "orats_iv30_daily_var_pit" in prereg.manifest.feature_ids
    for feat in EXPECTED_FEATURE_IDS:
        assert feat in prereg.manifest.feature_ids

    # Horizons, search budget, date windows, MRE, alpha, power, seed
    assert prereg.manifest.horizon_bars == 5
    assert prereg.horizons == EXPECTED_HORIZONS
    assert int(prereg.hyperparameter_space_spec["search_budget_trials"]) == 5
    assert prereg.date_range_train_val == ("2021-01-15", "2026-05-27")
    assert prereg.date_range_sealed_holdout == ("2026-05-28", "2026-11-24")
    assert prereg.manifest.sealed_holdout == ("2026-05-28", "2026-11-24")
    assert prereg.minimum_relevant_effect == 0.02
    assert prereg.nominal_alpha == 0.05
    assert prereg.target_power == 0.80
    assert prereg.manifest.random_seed == 42

    # Dual SHA-256 seals match round-trip seal_dr1_manifest_envelope
    assert len(prereg.manifest_sha256) == 64
    assert len(prereg.envelope_sha256) == 64
    ext_fields = {
        k: v
        for k, v in raw_json.items()
        if k not in REQUIRED_MANIFEST_FIELDS and k not in ("manifest_sha256", "envelope_sha256")
    }
    resealed = seal_dr1_manifest_envelope(prereg.manifest, ext_fields)
    assert resealed["manifest_sha256"] == prereg.manifest_sha256
    assert resealed["envelope_sha256"] == prereg.envelope_sha256

    # Tamper 1: mutate an extended field without updating envelope_sha256
    tampered_ext = copy.deepcopy(raw_json)
    tampered_ext["nominal_alpha"] = 0.20
    p1 = tmp_path / "tampered_ext.json"
    p1.write_text(json.dumps(tampered_ext, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        load_dr1_empirical_manifest(p1, require_seals=True)

    # Tamper 2: mutate core 20-field value + recompute envelope_sha256 (stale manifest_sha256)
    tampered_core = copy.deepcopy(raw_json)
    tampered_core["random_seed"] = 999
    tampered_core_env = _build_resigned_envelope(tampered_core, resign_manifest=False)
    p2 = tmp_path / "tampered_core.json"
    p2.write_text(json.dumps(tampered_core_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        load_dr1_empirical_manifest(p2, require_seals=True)

    # Tamper 3: strip envelope_sha256 with require_seals=True
    no_env = copy.deepcopy(raw_json)
    no_env.pop("envelope_sha256")
    p3 = tmp_path / "no_env_sha.json"
    p3.write_text(json.dumps(no_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="envelope_sha256"):
        load_dr1_empirical_manifest(p3, require_seals=True)

    # Tamper 4: strip manifest_sha256 with require_seals=True
    no_man = copy.deepcopy(raw_json)
    no_man.pop("manifest_sha256")
    no_man_env = _build_resigned_envelope(no_man, resign_manifest=False)
    p4 = tmp_path / "no_man_sha.json"
    p4.write_text(json.dumps(no_man_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="manifest_sha256"):
        load_dr1_empirical_manifest(p4, require_seals=True)

    # Tamper 5: wrong owner_engine even when resealed
    wrong_owner = copy.deepcopy(raw_json)
    wrong_owner["owner_engine"] = "DR-3"
    wrong_owner_env = _build_resigned_envelope(wrong_owner, resign_manifest=False)
    p5 = tmp_path / "wrong_owner.json"
    p5.write_text(json.dumps(wrong_owner_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="owner_engine"):
        load_dr1_empirical_manifest(p5, require_seals=True)


# ---------------------------------------------------------------------------
# 2. Sealed Holdout Barrier (`0` holdout rows)
# ---------------------------------------------------------------------------


def test_exploratory_sealed_holdout_barrier_zero_rows_and_breach_rejection(tmp_path: Path) -> None:
    """Verify phase='EXPLORATORY' enforces 0 holdout rows (2026-05-28..2026-11-24)
    in OHLCV, splits, and ORATS IV30, and rejects allow_holdout=True."""
    holdout_start = "2026-05-28"
    dataset = load_pit_volatility_dataset(
        data_root=default_oracle_data_root(),
        phase="EXPLORATORY",
        sealed_holdout_start=holdout_start,
        allow_holdout=False,
        max_iv_staleness_sessions=DEFAULT_MAX_IV_STALENESS_SESSIONS,
    )
    summary = dataset.audit_summary

    # Zero holdout dates admitted across OHLCV, splits, and ORATS IV30
    assert summary.date_min == "2021-01-15"
    assert summary.date_max is not None and summary.date_max <= "2026-05-27"
    assert summary.date_max < holdout_start
    assert summary.holdout_rows_excluded > 0
    assert summary.splits_holdout_excluded_count >= 1
    assert summary.orats_holdout_rows_excluded > 0
    assert summary.orats_post_close_breaches == 0
    assert len(dataset.holdout_barrier_result.holdout_indices) == 0
    assert len(dataset.orats_holdout_barrier_result.holdout_indices) == 0

    # Conservation laws hold cleanly
    assert (
        summary.rows_admitted + summary.rows_quarantined + summary.holdout_rows_excluded
        == summary.rows_total
    )
    assert (
        summary.orats_rows_admitted + summary.orats_rows_quarantined + summary.orats_holdout_rows_excluded
        == summary.orats_rows_total
    )

    # Every admitted bar and aligned ORATS IV30 date across all universes is <= 2026-05-27
    for uni_assets in dataset.assets_by_universe.values():
        for asset in uni_assets:
            for bar in asset.bars:
                td = str(bar["trade_date"])
                assert td <= "2026-05-27"
                assert td < holdout_start
                if bar.get("iv30") is not None:
                    iv_td = str(bar["iv30_trade_date"])
                    assert iv_td <= "2026-05-27"
                    assert iv_td <= td

    # Attempting allow_holdout=True in EXPLORATORY MUST raise HoldoutBarrierBreachError
    with pytest.raises(HoldoutBarrierBreachError):
        load_pit_volatility_dataset(
            data_root=default_oracle_data_root(),
            phase="EXPLORATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=True,
            symbols_filter=("SPY",),
        )

    # Direct holdout barrier checks must reject any date >= 2026-05-28 under EXPLORATORY
    with pytest.raises(HoldoutBarrierBreachError):
        assert_bars_respect_holdout_barrier(
            ["2026-05-26", "2026-05-27", "2026-05-28"],
            phase="EXPLORATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=False,
        )

    with pytest.raises(HoldoutBarrierBreachError):
        assert_bars_respect_holdout_barrier(
            ["2026-05-27", "2026-05-28"],
            phase="EXPLORATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=True,
        )

    # Strict raw-file barrier check must reject files containing holdout rows
    with pytest.raises(HoldoutBarrierBreachError):
        load_pit_volatility_dataset(
            data_root=default_oracle_data_root(),
            phase="EXPLORATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=False,
            symbols_filter=("SPY",),
            fail_on_holdout_rows_in_file=True,
        )

    # Runner itself MUST reject authorize_final_holdout=True under EXPLORATORY
    with pytest.raises(HoldoutBarrierBreachError):
        run_v2_exploratory(
            manifest_path=MANIFEST_PATH,
            report_dir=tmp_path / "forbidden_ho",
            symbols_filter=("SPY",),
            bootstrap_replicates=40,
            authorize_final_holdout=True,
        )


# ---------------------------------------------------------------------------
# 3. Exact Causal Truncation (`max_abs_diff == 0.0`) & Input Immutability
# ---------------------------------------------------------------------------


def _make_future_perturber(mode: str):
    """Build a future perturber that modifies BOTH bars[cut:] AND iv30_ann[cut:]."""

    def _perturb(
        paired_series: Sequence[tuple[dict[str, Any], float | None]],
        cut: int,
    ) -> list[tuple[dict[str, Any], float | None]]:
        out: list[tuple[dict[str, Any], float | None]] = []
        for idx, (bar, iv_val) in enumerate(paired_series):
            row = dict(bar)
            new_iv: float | None = iv_val
            if idx >= cut:
                if mode == "extreme_jump":
                    row["open"] = float(row["open"]) * 4.25
                    row["high"] = float(row["high"]) * 4.85
                    row["low"] = float(row["low"]) * 3.55
                    row["close"] = float(row["close"]) * 4.40
                    row["volume"] = float(row["volume"]) * 9.0 + 50_000.0
                    new_iv = 3.50 if iv_val is None else float(iv_val) * 6.0 + 1.25
                elif mode == "tiny_values":
                    row["open"] = float(row["open"]) * 0.14
                    row["high"] = float(row["high"]) * 0.16
                    row["low"] = float(row["low"]) * 0.11
                    row["close"] = float(row["close"]) * 0.15
                    row["volume"] = max(1.0, float(row["volume"]) * 0.05)
                    new_iv = 0.015
                elif mode == "none_and_invalid_iv":
                    row["open"] = float(row["open"]) * 2.15
                    row["high"] = float(row["high"]) * 2.45
                    row["low"] = float(row["low"]) * 1.85
                    row["close"] = float(row["close"]) * 2.20
                    row["volume"] = float(row["volume"]) * 3.0 + 10_000.0
                    cycle = (idx - cut) % 4
                    if cycle == 0:
                        new_iv = None
                    elif cycle == 1:
                        new_iv = math.nan
                    elif cycle == 2:
                        new_iv = -0.35
                    else:
                        new_iv = 0.0
                else:
                    raise ValueError(f"Unknown perturbation mode: {mode}")
                row["iv30"] = new_iv
            out.append((row, new_iv))
        return out

    return _perturb


def _assert_points_bit_identical(
    ref_pts: Sequence[HarIvForecastPointPy],
    cand_pts: Sequence[HarIvForecastPointPy],
    *,
    label: str,
) -> None:
    assert len(ref_pts) == len(cand_pts), f"{label}: length mismatch"
    for i, (r, c) in enumerate(zip(ref_pts, cand_pts)):
        assert r.bar_index == c.bar_index, f"{label}[{i}]: bar_index mismatch"
        assert r.time_utc_sec == c.time_utc_sec, f"{label}[{i}]: time_utc_sec mismatch"
        assert r.status == c.status, f"{label}[{i}]: status mismatch {r.status} vs {c.status}"
        assert r.fit_observations == c.fit_observations, f"{label}[{i}]: fit_observations mismatch"
        assert r.smearing_clamped == c.smearing_clamped, f"{label}[{i}]: smearing_clamped mismatch"
        assert r.abstain_reason == c.abstain_reason, f"{label}[{i}]: abstain_reason mismatch"
        for field_name in (
            "forecast_daily_var",
            "forecast_ann_vol",
            "log_forecast_var",
            "smearing_factor",
            "residual_var",
        ):
            rv = getattr(r, field_name)
            cv = getattr(c, field_name)
            if math.isnan(rv):
                assert math.isnan(cv), f"{label}[{i}].{field_name}: expected NaN, got {cv}"
            else:
                assert cv == rv, f"{label}[{i}].{field_name}: abs_diff={abs(cv - rv)} != 0.0"
        if r.coefficients is None:
            assert c.coefficients is None
        else:
            assert c.coefficients is not None and len(c.coefficients) == len(r.coefficients)
            for j, (rc, cc) in enumerate(zip(r.coefficients, c.coefficients)):
                assert cc == rc, f"{label}[{i}].coefficients[{j}]: abs_diff={abs(cc - rc)} != 0.0"


def test_exact_causal_truncation_and_immutability_real_and_synthetic() -> None:
    """Assert max_abs_diff == 0.0 under prefix truncation & future OHLCV+IV30 perturbations
    on real symbols (SPY, GGAL, SIVB) and synthetic series across all Log-HAR-IV and ORATS
    models for H in {2, 5, 10, 15}, and verify inputs are never mutated."""
    real_ds = load_pit_volatility_dataset(
        data_root=default_oracle_data_root(),
        phase="EXPLORATORY",
        sealed_holdout_start="2026-05-28",
        allow_holdout=False,
        symbols_filter=("SPY", "GGAL", "SIVB"),
    )
    symbol_series: dict[str, tuple[list[dict[str, Any]], list[float | None]]] = {}
    for uni_assets in real_ds.assets_by_universe.values():
        for asset in uni_assets:
            if asset.symbol not in symbol_series:
                bars_list = [dict(b) for b in asset.bars]
                iv_list = [b.get("iv30") for b in bars_list]
                symbol_series[asset.symbol] = (bars_list, iv_list)

    assert set(symbol_series.keys()) == {"SPY", "GGAL", "SIVB"}
    synth_bars, synth_iv = _generate_synthetic_heavy_tailed_ohlcv_iv30(n_bars=360, seed=777)
    symbol_series["SYNTH_HEAVY"] = (synth_bars, list(synth_iv))

    target_models = (
        *CANDIDATE_MODEL_IDS,
        "ORATS_IV30_CALIBRATED",
        "ORATS_IV30_RAW",
    )
    perturbation_modes = ("extreme_jump", "tiny_values", "none_and_invalid_iv")

    for sym, (bars, iv30_ann) in symbol_series.items():
        n = len(bars)
        paired = list(zip(bars, iv30_ann))
        cuts = sorted({max(90, n // 3), max(150, (2 * n) // 3), n - 20})
        cuts = [c for c in cuts if 1 <= c < n]
        assert len(cuts) >= 2

        # Snapshot inputs before running any model to verify strict non-mutation
        bars_snapshot = copy.deepcopy(bars)
        iv_snapshot = copy.deepcopy(iv30_ann)

        for horizon in EXPECTED_HORIZONS:
            full_all = evaluate_all_dr1_v2_models_for_symbol(
                bars, iv30_ann, horizon_bars=horizon
            )
            assert set(full_all.keys()) == set(ALL_EVALUATED_MODEL_IDS)
            # Confirm we actually got OK forecasts (not trivially all-ABSTAIN!)
            for m_id in target_models:
                ok_count = sum(1 for pt in full_all[m_id] if pt.status == "OK")
                assert ok_count > 50, f"{sym} H={horizon} {m_id} produced too few OK forecasts ({ok_count})"

            # 1. Exact truncation + all 3 perturbation regimes via validation_harness
            for mode in perturbation_modes:
                perturber = _make_future_perturber(mode)

                def _compute_matrix(
                    seq: Sequence[tuple[dict[str, Any], float | None]],
                    _h: int = horizon,
                ) -> np.ndarray:
                    b_seq = [item[0] for item in seq]
                    iv_seq = [item[1] for item in seq]
                    res = evaluate_all_dr1_v2_models_for_symbol(
                        b_seq, iv_seq, horizon_bars=_h
                    )
                    return np.column_stack(
                        [
                            np.asarray(
                                [pt.forecast_daily_var for pt in res[m_id]],
                                dtype=np.float64,
                            )
                            for m_id in target_models
                        ]
                    )

                trunc_res = causal_replay_and_truncation_test(
                    _compute_matrix,
                    paired,
                    cuts,
                    tol=0.0,
                    perturb_future_fn=perturber,
                )
                assert trunc_res.passed is True, f"Causal truncation failed for {sym} H={horizon} mode={mode}"
                assert trunc_res.nan_mask_identical is True
                assert trunc_res.max_abs_diff == 0.0

                # Deep bit-level verification of all HarIvForecastPointPy fields at representative cut
                cut_mid = cuts[-1]
                pert_paired = perturber(paired, cut_mid)
                pert_res = evaluate_all_dr1_v2_models_for_symbol(
                    [p[0] for p in pert_paired],
                    [p[1] for p in pert_paired],
                    horizon_bars=horizon,
                )
                for m_id in target_models:
                    _assert_points_bit_identical(
                        full_all[m_id][:cut_mid],
                        pert_res[m_id][:cut_mid],
                        label=f"{sym}:H={horizon}:{mode}:{m_id}",
                    )

        # Direct API calls immutability check
        _ = evaluate_causal_har_iv_series(
            bars, iv30_ann, horizon_bars=5, spec=V2_CANDIDATE_SPECS["v2d_har_iv_exp_duan_ridge1"]
        )
        _ = evaluate_orats_iv30_raw_series(bars, iv30_ann, horizon_bars=5)
        _ = evaluate_orats_iv30_calibrated_series(bars, iv30_ann, horizon_bars=5)

        assert bars == bars_snapshot, f"Input bars mutated for {sym}"
        assert len(iv30_ann) == len(iv_snapshot)
        for orig, cur in zip(iv_snapshot, iv30_ann):
            if orig is None:
                assert cur is None
            elif isinstance(orig, float) and math.isnan(orig):
                assert isinstance(cur, float) and math.isnan(cur)
            else:
                assert cur == orig, f"Input iv30_ann mutated for {sym}"


# ---------------------------------------------------------------------------
# 4. Independent Numerical Reference: Ridge, Duan, Jensen, Windows & Missing IV
# ---------------------------------------------------------------------------


def test_independent_numerical_reference_ridge_duan_jensen_windows_and_missing_iv() -> None:
    """Verify exact 1e-9 parity against independent NumPy implementations of:
    - Unpenalized-intercept Ridge (`lambda=1e-4` and `lambda=1.0`)
    - Duan smearing vs Gaussian Jensen on heavy-tailed residuals
    - `rolling_252` vs `expanding` fit windows
    - `ORATS_IV30_RAW` & `ORATS_IV30_CALIBRATED`
    - Strict missing/invalid IV30 exclusion & ABSTAIN/NaN behavior (zero fallback).
    """
    # Part A: Direct Ridge solver verification (unpenalized intercept vs penalized intercept)
    rng = np.random.default_rng(42)
    X_syn = np.column_stack([np.ones(120), rng.normal(loc=-7.5, scale=0.8, size=(120, 4))])
    y_syn = -7.2 + 0.35 * X_syn[:, 1] + 0.25 * X_syn[:, 2] + 0.15 * X_syn[:, 3] + 0.20 * X_syn[:, 4] + rng.normal(0.0, 0.3, size=120)
    xtx = X_syn.T @ X_syn
    xty = X_syn.T @ y_syn

    for lam in (1e-4, 1.0):
        got = solve_ridge_linear_system(xtx.copy(), xty.copy(), lam, penalize_intercept=False)
        assert got is not None
        expected = np.linalg.solve(xtx + np.diag([0.0, lam, lam, lam, lam]), xty)
        np.testing.assert_allclose(got, expected, rtol=1e-12, atol=1e-12)

    # Confirm lambda=1.0 genuinely leaves the intercept unpenalized
    beta_unpen = solve_ridge_linear_system(xtx.copy(), xty.copy(), 1.0, penalize_intercept=False)
    beta_pen_all = np.linalg.solve(xtx + np.eye(5), xty)
    assert beta_unpen is not None
    assert abs(float(beta_unpen[0]) - float(beta_pen_all[0])) > 1e-3

    # Singular system returns None cleanly
    zero_xtx = np.zeros((5, 5), dtype=np.float64)
    assert solve_ridge_linear_system(zero_xtx, np.zeros(5), 0.0, penalize_intercept=False) is None

    # Part B: Full synthetic series verification across all 5 v2 candidates + ORATS baselines
    bars, iv30_ann = _generate_synthetic_heavy_tailed_ohlcv_iv30(n_bars=360, seed=20261202)
    assert set(V2_CANDIDATE_SPECS.keys()) == set(EXPECTED_CANDIDATE_IDS)
    assert tuple(BASELINE_MODEL_IDS) == EXPECTED_BASELINE_IDS
    assert tuple(CANDIDATE_MODEL_IDS) == EXPECTED_CANDIDATE_IDS

    # Check both early index (n_fit < 252, rolling == expanding) and late index (n_fit > 252, rolling != expanding)
    check_indices = (130, 345)

    for horizon in EXPECTED_HORIZONS:
        all_out = evaluate_all_dr1_v2_models_for_symbol(bars, iv30_ann, horizon_bars=horizon)

        for model_id in EXPECTED_CANDIDATE_IDS:
            spec: HarIvModelSpec = V2_CANDIDATE_SPECS[model_id]
            series_out = all_out[model_id]
            assert len(series_out) == len(bars)

            for t in check_indices:
                pt = series_out[t]
                ref = _independent_ref_har_iv_at_index(
                    bars,
                    iv30_ann,
                    t=t,
                    horizon_bars=horizon,
                    window_mode=spec.window_mode,
                    ridge_lambda=spec.ridge_lambda,
                    retransformation=spec.retransformation,
                    train_window=spec.train_window,
                    min_fit_observations=spec.min_fit_observations,
                    eps=spec.eps,
                )
                assert ref["status"] == "OK"
                assert pt.status == "OK"
                assert pt.fit_observations == ref["fit_observations"]
                assert pt.smearing_clamped is False
                assert pt.coefficients is not None
                assert len(pt.coefficients) == 5
                assert all(math.isfinite(c) for c in pt.coefficients)

                for got_c, ref_c in zip(pt.coefficients, ref["coefficients"]):
                    assert got_c == pytest.approx(ref_c, rel=1e-9, abs=1e-9)
                assert pt.log_forecast_var == pytest.approx(ref["log_forecast_var"], rel=1e-9, abs=1e-9)
                assert pt.residual_var == pytest.approx(ref["residual_var"], rel=1e-9, abs=1e-9)
                assert pt.smearing_factor == pytest.approx(ref["smearing_factor"], rel=1e-9, abs=1e-9)
                assert pt.forecast_daily_var == pytest.approx(ref["forecast_daily_var"], rel=1e-9, abs=1e-9)
                assert pt.forecast_ann_vol == pytest.approx(ref["forecast_ann_vol"], rel=1e-9, abs=1e-9)
                assert math.isfinite(pt.forecast_daily_var) and pt.forecast_daily_var > 0.0
                assert math.isfinite(pt.forecast_ann_vol) and pt.forecast_ann_vol > 0.0

        # Verify heavy-tailed Duan smearing differs meaningfully from Gaussian Jensen (v2c vs v2b)
        pt_jensen = all_out["v2b_har_iv_exp_jensen"][345]
        pt_duan = all_out["v2c_har_iv_exp_duan"][345]
        assert pt_jensen.fit_observations == pt_duan.fit_observations
        assert pt_jensen.log_forecast_var == pytest.approx(pt_duan.log_forecast_var, rel=1e-12, abs=1e-12)
        gaussian_factor = math.exp(0.5 * pt_jensen.residual_var)
        assert abs(pt_duan.smearing_factor - gaussian_factor) > 1e-3, (
            f"Expected heavy-tailed Duan smearing ({pt_duan.smearing_factor}) to differ "
            f"from Gaussian exp(0.5*sigma2) ({gaussian_factor}) at H={horizon}"
        )
        assert abs(pt_duan.forecast_daily_var - pt_jensen.forecast_daily_var) > 0.0

        # Verify rolling_252 vs expanding behavior: identical at t=130 (<252), distinct at t=345 (>252)
        pt_exp_early = all_out["v2d_har_iv_exp_duan_ridge1"][130]
        pt_roll_early = all_out["v2e_har_iv_roll252_duan_ridge1"][130]
        assert pt_exp_early.fit_observations == pt_roll_early.fit_observations < 252
        assert pt_exp_early.forecast_daily_var == pytest.approx(
            pt_roll_early.forecast_daily_var, rel=1e-12, abs=1e-12
        )

        pt_exp_late = all_out["v2d_har_iv_exp_duan_ridge1"][345]
        pt_roll_late = all_out["v2e_har_iv_roll252_duan_ridge1"][345]
        assert pt_roll_late.fit_observations == 252
        assert pt_exp_late.fit_observations > 252
        assert abs(pt_exp_late.forecast_daily_var - pt_roll_late.forecast_daily_var) > 0.0

        # Verify ridge_lambda=1.0 differs from ridge_lambda=1e-4 (v2d vs v2c)
        pt_r1 = all_out["v2d_har_iv_exp_duan_ridge1"][345]
        pt_r1e4 = all_out["v2c_har_iv_exp_duan"][345]
        assert pt_r1.coefficients is not None and pt_r1e4.coefficients is not None
        assert max(abs(a - b) for a, b in zip(pt_r1.coefficients, pt_r1e4.coefficients)) > 1e-4

        # Verify ORATS_IV30_RAW and ORATS_IV30_CALIBRATED against independent reference to 1e-9
        for t in check_indices:
            raw_pt = all_out["ORATS_IV30_RAW"][t]
            expected_raw_var = (iv30_ann[t] ** 2) / _TRADING_DAYS_PER_YEAR
            assert raw_pt.status == "OK"
            assert raw_pt.forecast_daily_var == pytest.approx(expected_raw_var, rel=1e-12, abs=1e-12)
            assert raw_pt.forecast_ann_vol == pytest.approx(iv30_ann[t], rel=1e-12, abs=1e-12)

            cal_pt = all_out["ORATS_IV30_CALIBRATED"][t]
            cal_ref = _independent_ref_orats_calibrated_at_index(
                bars, iv30_ann, t=t, horizon_bars=horizon
            )
            assert cal_pt.status == "OK"
            assert cal_pt.fit_observations == cal_ref["fit_observations"]
            assert cal_pt.coefficients is not None and len(cal_pt.coefficients) == 2
            for got_c, ref_c in zip(cal_pt.coefficients, cal_ref["coefficients"]):
                assert got_c == pytest.approx(ref_c, rel=1e-9, abs=1e-9)
            assert cal_pt.smearing_factor == pytest.approx(cal_ref["smearing_factor"], rel=1e-9, abs=1e-9)
            assert cal_pt.forecast_daily_var == pytest.approx(cal_ref["forecast_daily_var"], rel=1e-9, abs=1e-9)
            assert cal_pt.forecast_ann_vol == pytest.approx(cal_ref["forecast_ann_vol"], rel=1e-9, abs=1e-9)

    # Part C: Missing / None / NaN / <= 0 / Inf IV30 exclusion & strict ABSTAIN/NaN behavior
    iv_with_gaps: list[float | None] = list(iv30_ann)
    bad_fit_indices: dict[int, float | None] = {
        40: None,
        55: math.nan,
        70: 0.0,
        85: -0.20,
        100: math.inf,
    }
    bad_forecast_indices: dict[int, float | None] = {
        180: None,
        190: math.nan,
        200: 0.0,
        210: -0.30,
    }
    for idx, bad_val in {**bad_fit_indices, **bad_forecast_indices}.items():
        iv_with_gaps[idx] = bad_val

    clean_h5 = evaluate_all_dr1_v2_models_for_symbol(bars, iv30_ann, horizon_bars=5)
    gapped_h5 = evaluate_all_dr1_v2_models_for_symbol(bars, iv_with_gaps, horizon_bars=5)

    # 1. At every invalid forecast date t, ALL IV-dependent models MUST ABSTAIN with NaN (zero fallback)
    iv_dependent_models = (*EXPECTED_CANDIDATE_IDS, "ORATS_IV30_RAW", "ORATS_IV30_CALIBRATED")
    for t_bad in bad_forecast_indices:
        for m_id in iv_dependent_models:
            pt = gapped_h5[m_id][t_bad]
            assert pt.status == "ABSTAIN", f"{m_id}[{t_bad}] must ABSTAIN on invalid IV30"
            assert math.isnan(pt.forecast_daily_var), f"{m_id}[{t_bad}] hid NaN in forecast_daily_var"
            assert math.isnan(pt.forecast_ann_vol), f"{m_id}[{t_bad}] hid NaN in forecast_ann_vol"
            assert math.isnan(pt.log_forecast_var), f"{m_id}[{t_bad}] hid NaN in log_forecast_var"
            assert pt.abstain_reason is not None and len(pt.abstain_reason) > 0

        # OHLCV-only baselines remain unaffected by missing IV30
        for ohlcv_model in ("CAUSAL_RW20", "EXPANDING_MEAN_VAR", "V1_LOG_HAR_RV_ROLL252"):
            b_pt = gapped_h5[ohlcv_model][t_bad]
            assert b_pt.status == "OK"
            assert math.isfinite(b_pt.forecast_daily_var) and b_pt.forecast_daily_var > 0.0

    # 2. At a clean post-gap index t=260, all 9 bad IV indices (s <= 255) are strictly excluded from fit
    t_after_gaps = 260
    for model_id in EXPECTED_CANDIDATE_IDS:
        spec = V2_CANDIDATE_SPECS[model_id]
        pt_gap = gapped_h5[model_id][t_after_gaps]
        pt_clean = clean_h5[model_id][t_after_gaps]
        ref_gap = _independent_ref_har_iv_at_index(
            bars,
            iv_with_gaps,
            t=t_after_gaps,
            horizon_bars=5,
            window_mode=spec.window_mode,
            ridge_lambda=spec.ridge_lambda,
            retransformation=spec.retransformation,
            train_window=spec.train_window,
            min_fit_observations=spec.min_fit_observations,
            eps=spec.eps,
        )
        assert pt_gap.status == "OK"
        assert pt_gap.fit_observations == ref_gap["fit_observations"]
        # Both rolling_252 and expanding have < 252 eligible pairs at t=260, so exactly 9 excluded
        assert pt_gap.fit_observations == pt_clean.fit_observations - 9
        assert pt_gap.coefficients is not None
        for got_c, ref_c in zip(pt_gap.coefficients, ref_gap["coefficients"]):
            assert got_c == pytest.approx(ref_c, rel=1e-9, abs=1e-9)
        assert pt_gap.forecast_daily_var == pytest.approx(ref_gap["forecast_daily_var"], rel=1e-9, abs=1e-9)

    cal_gap = gapped_h5["ORATS_IV30_CALIBRATED"][t_after_gaps]
    cal_gap_ref = _independent_ref_orats_calibrated_at_index(
        bars, iv_with_gaps, t=t_after_gaps, horizon_bars=5
    )
    assert cal_gap.status == "OK"
    assert cal_gap.fit_observations == cal_gap_ref["fit_observations"]
    assert cal_gap.forecast_daily_var == pytest.approx(cal_gap_ref["forecast_daily_var"], rel=1e-9, abs=1e-9)


# ---------------------------------------------------------------------------
# 5. Deterministic Reproducibility & On-Disk Report Integrity
# ---------------------------------------------------------------------------


def test_deterministic_reproducibility_on_real_subset(tmp_path: Path) -> None:
    """Two independent exploratory runs on a fast real-symbol subset must emit identical
    report_sha256, canonical JSON bytes, and Markdown output."""
    subset = ("SPY", "QQQ", "GGAL", "NVDA")
    dir_1 = tmp_path / "v2_run_1"
    dir_2 = tmp_path / "v2_run_2"

    rep_1 = run_v2_exploratory(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_1,
        symbols_filter=subset,
        bootstrap_replicates=100,
    )
    rep_2 = run_v2_exploratory(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_2,
        symbols_filter=subset,
        bootstrap_replicates=100,
    )

    assert rep_1["report_sha256"] == rep_2["report_sha256"]
    assert len(rep_1["report_sha256"]) == 64
    assert rep_1["phase"] == "EXPLORATORY"
    assert rep_1["implement_authorized"] is False
    assert rep_1["is_holdout_consumed"] is False

    json_path_1 = dir_1 / "dr1_v2_exploratory_report.json"
    json_path_2 = dir_2 / "dr1_v2_exploratory_report.json"
    md_path_1 = dir_1 / "dr1_v2_exploratory_report.md"
    md_path_2 = dir_2 / "dr1_v2_exploratory_report.md"
    assert json_path_1.is_file() and json_path_2.is_file()
    assert md_path_1.is_file() and md_path_2.is_file()

    text_1 = json_path_1.read_text(encoding="utf-8")
    text_2 = json_path_2.read_text(encoding="utf-8")
    assert text_1 == text_2

    md_1 = md_path_1.read_text(encoding="utf-8")
    md_2 = md_path_2.read_text(encoding="utf-8")
    assert md_1 == md_2

    parsed_1 = json.loads(text_1, parse_constant=_strict_no_nan_constant)
    parsed_2 = json.loads(text_2, parse_constant=_strict_no_nan_constant)
    canon_1 = json.dumps(parsed_1, sort_keys=True, allow_nan=False).encode("utf-8")
    canon_2 = json.dumps(parsed_2, sort_keys=True, allow_nan=False).encode("utf-8")
    assert canon_1 == canon_2
    assert b"NaN" not in canon_1 and b"Infinity" not in canon_1

    verify_copy = dict(parsed_1)
    declared_sha = verify_copy.pop("report_sha256")
    assert compute_report_sha256(verify_copy) == declared_sha

    _assert_no_local_paths_or_secrets(text_1, "subset dr1_v2_exploratory_report.json")
    _assert_no_local_paths_or_secrets(md_1, "subset dr1_v2_exploratory_report.md")


def test_on_disk_v2_exploratory_report_integrity_causality_pvals_and_governance() -> None:
    """Comprehensive audit of on-disk research/volatility_vrp/reports/dr1_v2_exploratory_report.{json,md}."""
    assert REPORT_JSON_PATH.is_file(), f"Missing on-disk DR-1 v2 JSON report at {REPORT_JSON_PATH}"
    assert REPORT_MD_PATH.is_file(), f"Missing on-disk DR-1 v2 Markdown report at {REPORT_MD_PATH}"

    prereg = load_dr1_empirical_manifest(MANIFEST_PATH, require_seals=True)
    holdout_start = prereg.manifest.sealed_holdout[0]
    assert holdout_start == "2026-05-28"

    raw_json_text = REPORT_JSON_PATH.read_text(encoding="utf-8")
    raw_md_text = REPORT_MD_PATH.read_text(encoding="utf-8")

    # 1. Strict JSON (zero NaN/Infinity tokens) & zero absolute local paths or secrets
    report = json.loads(raw_json_text, parse_constant=_strict_no_nan_constant)
    dumped = json.dumps(report, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped and "Infinity" not in dumped
    _assert_no_local_paths_or_secrets(raw_json_text, "on-disk dr1_v2_exploratory_report.json")
    _assert_no_local_paths_or_secrets(raw_md_text, "on-disk dr1_v2_exploratory_report.md")

    # 2. Recomputed report_sha256 matches stored report_sha256 & seals appear in Markdown
    verify_copy = dict(report)
    declared_sha = verify_copy.pop("report_sha256")
    assert isinstance(declared_sha, str) and len(declared_sha) == 64
    assert compute_report_sha256(verify_copy) == declared_sha
    assert declared_sha in raw_md_text
    assert prereg.manifest_sha256 in raw_md_text
    assert prereg.envelope_sha256 in raw_md_text

    # 3. Exploratory governance invariants (NEVER authorized, NEVER consumes holdout)
    assert report["owner_engine"] == "DR-1"
    assert report["phase"] == "EXPLORATORY"
    assert report["implement_authorized"] is False
    assert report["used_sealed_holdout"] is False
    assert report["is_holdout_consumed"] is False
    assert report["pit_valid"] is True
    assert report["dag_valid"] is True
    assert report["manifest_sha256"] == prereg.manifest_sha256
    assert report["envelope_sha256"] == prereg.envelope_sha256
    assert report["code_git_commit_sha"] == prereg.code_git_commit_sha
    assert report["exploratory_synthesis"]["implement_authorized"] is False
    assert report["governance"] == dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META)
    assert prereg.data_snapshot_version in raw_md_text
    assert prereg.code_git_commit_sha in raw_md_text

    # 4. Zero holdout bars (OHLCV, ORATS, splits)
    hb = report["holdout_barrier_audit"]
    assert hb["phase"] == "EXPLORATORY"
    assert hb["holdout_authorized"] is False
    assert hb["used_sealed_holdout"] is False
    assert hb["is_holdout_consumed"] is False
    assert hb["max_date_strictly_before_holdout"] is True
    assert str(hb["max_loaded_date"]) <= "2026-05-27"
    assert int(hb["holdout_ohlcv_rows_loaded"]) == 0
    assert int(hb["holdout_orats_rows_loaded"]) == 0
    assert int(hb["holdout_splits_loaded"]) == 0
    assert int(hb["holdout_ohlcv_rows_excluded"]) > 0
    assert int(hb["holdout_orats_rows_excluded"]) > 0
    assert int(hb["holdout_splits_excluded"]) >= 1
    assert int(hb["orats_post_close_breaches"]) == 0

    audit = report["dataset_audit"]
    assert "data_root_resolved" not in audit
    assert audit["data_snapshot_sha256"] == prereg.data_snapshot_version
    assert audit["date_max"] <= "2026-05-27"
    assert audit["date_max"] < holdout_start
    assert int(audit["holdout_rows_excluded"]) > 0
    assert int(audit["orats_holdout_rows_excluded"]) > 0
    assert int(audit["splits_holdout_excluded_count"]) >= 1
    assert int(audit["orats_post_close_breaches"]) == 0
    assert "BYMA_LITE" in audit["universes_unavailable"]

    # 5. Causal truncation audit passed with max_abs_diff == 0.0 on >= 10 required symbols
    trunc = report["causal_truncation_audit"]
    assert trunc["all_passed"] is True
    assert float(trunc["tol"]) == 0.0
    assert float(trunc["max_abs_diff"]) == 0.0
    assert trunc["perturbed_both_ohlcv_and_iv30"] is True
    checked_syms = set(trunc["symbols_checked"])
    assert int(trunc["n_symbols_checked"]) == len(checked_syms) >= 10
    assert REQUIRED_CAUSAL_AUDIT_SYMBOLS.issubset(checked_syms), (
        f"Missing required causal audit symbols: {REQUIRED_CAUSAL_AUDIT_SYMBOLS - checked_syms}"
    )
    for m_id in ALL_EVALUATED_MODEL_IDS:
        assert float(trunc["max_abs_diff_by_model"][m_id]) == 0.0
    for h in EXPECTED_HORIZONS:
        assert float(trunc["max_abs_diff_by_horizon"][f"H{h}"]) == 0.0

    # 6. Structured RW-60, SPA, bootstrap, circular-shift, MCS & fold-window invariants
    joint = report["joint_multiplicity_60"]
    n_boot = int(joint["n_boot"])
    assert n_boot == 2000
    assert int(joint["n_hypotheses"]) == 60
    assert int(joint["n_cells_evaluated"]) == 12
    assert int(joint["n_candidates"]) == 5
    min_p_floor = 1.0 / float(n_boot + 1)

    for family_key in ("romano_wolf_60_qlike_by_reference", "romano_wolf_60_mse_by_reference"):
        for ref_id in EXPECTED_BASELINE_IDS:
            rw_obj = joint[family_key][ref_id]
            raw_map = rw_obj["raw_p_values"]
            adj_map = rw_obj["adjusted_p_values"]
            assert len(raw_map) == 60 and len(adj_map) == 60
            for hk, p_raw in raw_map.items():
                p_adj = float(adj_map[hk])
                p_r = float(p_raw)
                assert min_p_floor - 1e-12 <= p_r <= 1.0
                assert min_p_floor - 1e-12 <= p_adj <= 1.0
                assert p_adj + 1e-12 >= p_r

    for spa_family_key in ("spa_60_qlike_by_reference", "spa_60_mse_by_reference"):
        for ref_id in EXPECTED_BASELINE_IDS:
            spa_obj = joint[spa_family_key][ref_id]
            p_l, p_c, p_u = float(spa_obj["p_lower"]), float(spa_obj["p_consistent"]), float(spa_obj["p_upper"])
            assert min_p_floor - 1e-12 <= p_l <= p_c + 1e-12
            assert p_c <= p_u + 1e-12
            assert p_u <= 1.0

    for h in EXPECTED_HORIZONS:
        mcs_h = joint["mcs_95_by_horizon_pooled"][f"H{h}"]
        for mcs_metric in ("qlike", "mse_pct2"):
            p_map = mcs_h[mcs_metric]["p_values"]
            assert len(p_map) == 10
            assert len(mcs_h[mcs_metric]["included_names"]) >= 1
            for m_id, p_val in p_map.items():
                assert min_p_floor - 1e-12 <= float(p_val) <= 1.0, f"pooled MCS H{h}.{mcs_metric}[{m_id}]={p_val}"

    cells = report["cells"]
    assert len(cells) == 16
    eval_cells = [c for c in cells if c["status"] == "EVALUATED"]
    unavail_cells = [c for c in cells if c["status"] == "DATA_UNAVAILABLE"]
    assert len(eval_cells) == 12
    assert len(unavail_cells) == 4
    for u_cell in unavail_cells:
        assert u_cell["universe"] == "BYMA_LITE"
        assert u_cell["implement_authorized"] is False
        assert int(u_cell["n_symbols"]) == 0

    for cell in eval_cells:
        assert cell["implement_authorized"] is False
        assert cell["zero_label_overlap"] is True
        assert int(cell["effective_embargo_bars"]) >= int(cell["horizon_bars"])
        for fold in cell["folds"]:
            for win_key in ("train_window", "cal_window", "test_window"):
                win = fold.get(win_key)
                if win is not None:
                    assert str(win[0]) < holdout_start
                    assert str(win[1]) < holdout_start

        for mcs_metric in ("qlike", "mse_pct2"):
            p_map = cell["mcs_95"][mcs_metric]["p_values"]
            assert len(p_map) == 10
            assert len(cell["mcs_95"][mcs_metric]["included_names"]) >= 1
            for p_val in p_map.values():
                assert min_p_floor - 1e-12 <= float(p_val) <= 1.0

        for cand_id in EXPECTED_CANDIDATE_IDS:
            for base_id in EXPECTED_BASELINE_IDS:
                pw = cell["pairwise_vs_baselines"][cand_id][base_id]
                p_boot = float(pw["stationary_bootstrap"]["p_value_greater"])
                p_shift = float(pw["circular_shift_null"]["p_value"])
                p_rw = float(pw["p_romano_wolf_60"])
                p_rw_raw = float(pw["p_romano_wolf_60_raw"])
                p_rw_mse = float(pw["p_romano_wolf_60_mse"])
                spa_c = pw["spa_cell_qlike"]
                for p_val in (
                    p_boot,
                    p_shift,
                    p_rw,
                    p_rw_raw,
                    p_rw_mse,
                    float(spa_c["p_lower"]),
                    float(spa_c["p_consistent"]),
                    float(spa_c["p_upper"]),
                ):
                    assert min_p_floor - 1e-12 <= p_val <= 1.0

    # 7. Recursive catch-all audit: ZERO resampling/multiplicity p-values below 1/(B+1) anywhere in JSON
    p_entries = _collect_recursive_pvalues(report)
    assert len(p_entries) >= 60 * 4, f"Expected full RW-60/SPA/bootstrap/circular-shift/MCS p-values, found {len(p_entries)}"
    for p_path, p_val in p_entries:
        assert math.isfinite(p_val), f"Non-finite p-value at {p_path}: {p_val}"
        assert p_val > 0.0, f"Exact zero p-value forbidden at {p_path}: {p_val}"
        assert min_p_floor - 1e-12 <= p_val <= 1.0, (
            f"p-value out of [1/(B+1), 1.0] at {p_path}: {p_val} (floor={min_p_floor})"
        )
