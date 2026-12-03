"""F3-8 Comprehensive Pytest Suite for DR-3 v2 Exploratory Engine & Runner.

Covers all 5 mandatory verification domains:
1. Exploratory manifest schema (20 DR-7 ExperimentManifest fields), DR-3 ownership,
   dual SHA-256 seals (``manifest_sha256`` + ``envelope_sha256``), and tamper rejection.
2. Strict sealed-holdout barrier under ``phase='EXPLORATORY'`` (0 bars in
   ``2026-05-28 .. 2026-11-24`` across OHLCV, SPY, splits, and ORATS IV30; SPY strictly
   excluded from ``US_FULL_EX_SPY`` targets; ``BYMA_LITE`` is ``DATA_UNAVAILABLE``).
3. Exact joint symbol + ``SPY`` causal prefix truncation & future perturbation
   (``max_abs_diff == 0.0`` across all 5 causal features and ``beta_hat`` on active and
   delisted real symbols) plus independent math reference checks (``1e-9`` tolerance).
4. Zero label overlap (``embargo_bars >= 15 >= H`` across all 4 folds and 16 cells),
   strictly ``train``-only block Gram-Schmidt ``OrthogonalizerTransform`` (cross-block
   Pearson ``|corr| <= 1e-10`` and positive ``effective_rank`` gain), strictly ``cal``-only
   calibrators (Raw, Platt, monotonic PAVA in ``[0.01, 0.99]``, TempShrink ``T >= 1.0``),
   3 baselines, selective abstention / net bps, and exact Murphy Brier identity
   (``<= 1e-12``).
5. Deterministic subset reproducibility and full integrity audit of on-disk
   ``dr3_v2_exploratory_report.{json,md}`` (strict JSON, recomputed ``report_sha256``,
   exploratory governance flags, zero local paths/secrets, all 16 evaluated cells +
   ``BYMA_LITE`` ``DATA_UNAVAILABLE``, 64-hypothesis RW & SPA, MCS 95% over 7 models,
   prospective MDE/power at ``M in {1, 2, 4, 8}`` for ``T_oos`` and ``T=126``, and
   universal ``p_value >= 1 / (2000 + 1)`` floor).
"""

from __future__ import annotations

import copy
import datetime as dt
import json
import math
from pathlib import Path
import re
from typing import Any, Mapping, Sequence

import numpy as np
import pytest
from scipy.special import expit

from validation_harness import (
    REQUIRED_MANIFEST_FIELDS,
    ExperimentManifest,
    HoldoutBarrierBreachError,
    ManifestValidationError,
    causal_replay_and_truncation_test,
    compute_report_sha256,
    murphy_brier_decomposition,
    synchronized_circular_shift_null,
)

import directional_swing
from directional_swing.dataset_loader import default_oracle_data_root
from directional_swing.run_v2_exploratory import run_v2_exploratory
from directional_swing.v2_market_neutral import (
    IQR_TO_STD_NORMAL_SCALE,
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
    LoadedV2MarketNeutralDataset,
    OrthogonalizerTransform,
    SymbolCausalBundle,
    V2CellEvaluationResult,
    audit_v2_holdout_barrier,
    compute_symbol_causal_features_and_targets,
    compute_v2_abstention_metrics,
    evaluate_v2_cell,
    fit_isotonic_pava_calibrator,
    fit_l2_logistic_regression,
    fit_orthogonalizer_on_train,
    fit_platt_calibrator,
    fit_temperature_shrink_calibrator,
    load_dr3_v2_exploratory_manifest,
    load_v2_market_neutral_dataset,
    make_circular_shift_brier_stat_fn,
    precompute_v2_symbol_bundles,
    run_joint_symbol_spy_truncation_audit,
    verify_dr3_v2_feature_dag,
)

SWING_ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = SWING_ROOT / "manifests" / "dr3_v2_exploratory_manifest.json"
REPORT_JSON_PATH = SWING_ROOT / "reports" / "dr3_v2_exploratory_report.json"
REPORT_MD_PATH = SWING_ROOT / "reports" / "dr3_v2_exploratory_report.md"

SEALED_HOLDOUT_START = "2026-05-28"
SEALED_HOLDOUT_END = "2026-11-24"
EXPECTED_CANDIDATES: tuple[str, ...] = (
    "v2a_ortho_raw",
    "v2b_ortho_platt",
    "v2c_ortho_isotonic_pava",
    "v2d_ortho_temp_shrink",
)
EXPECTED_BASELINES: tuple[str, ...] = (
    "CONST_050",
    "CAUSAL_BASE_RATE",
    "SIMPLE_RS_SPY_1F",
)
EXPECTED_FEATURES: tuple[str, ...] = (
    "axis1_rs_spy_20d_rank",
    "axis1_rs_spy_5d_rank",
    "axis2_avwap_ema20_ext_ortho",
    "axis2_short_rev_ortho",
    "axis3_vol_regime_ortho",
)
EXPECTED_HORIZONS: tuple[int, ...] = (2, 5, 10, 15)
CROSS_BLOCK_PAIRS: tuple[tuple[int, int], ...] = (
    (0, 2),
    (0, 3),
    (0, 4),
    (1, 2),
    (1, 3),
    (1, 4),
    (2, 4),
    (3, 4),
)

# Reject secrets and absolute local paths (Windows drive paths & Unix home paths)
SECRET_AND_LOCAL_PATH_RE = re.compile(
    r"(?:api[_-]?key|secret|password|bearer\s+[a-z0-9]|(?<![a-z0-9_])[a-z]:[\\/]|/home/|/users/)",
    re.IGNORECASE,
)


def _strict_no_nan_constant(token: str) -> Any:
    raise AssertionError(f"Non-finite token found in JSON artifact: {token!r}")


def _assert_no_local_paths_or_secrets(text: str, label: str) -> None:
    lower = text.lower()
    assert "c:\\dev" not in lower, f"Found C:\\dev absolute path in {label}"
    assert "c:/dev" not in lower, f"Found C:/dev absolute path in {label}"
    match = SECRET_AND_LOCAL_PATH_RE.search(text)
    assert match is None, f"Forbidden secret or local path {match.group(0)!r} found in {label}"


def _resign_manifest_envelope(
    raw_json: Mapping[str, Any],
    *,
    resign_core_manifest: bool = False,
) -> dict[str, Any]:
    """Recompute DR-7 manifest/envelope seals for tamper-detection tests."""
    env = copy.deepcopy(dict(raw_json))
    env.pop("envelope_sha256", None)
    if resign_core_manifest:
        env.pop("manifest_sha256", None)
        core = {k: env[k] for k in REQUIRED_MANIFEST_FIELDS}
        env["manifest_sha256"] = ExperimentManifest.from_dict(core).canonical_sha256()
    env["envelope_sha256"] = compute_report_sha256(env)
    return env


def _generate_synthetic_paired_bars(
    n_bars: int = 140,
    *,
    seed: int = 20261203,
    beta_true: float = 1.35,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Generate deterministic pre-holdout synthetic (asset_bars, spy_bars) with exact date alignment."""
    rng = np.random.default_rng(np.random.PCG64(seed))
    start_date = dt.date(2022, 1, 3)
    asset_bars: list[dict[str, Any]] = []
    spy_bars: list[dict[str, Any]] = []

    px_a = 100.0
    px_m = 400.0
    cur_date = start_date
    for _ in range(n_bars):
        while cur_date.weekday() >= 5:
            cur_date += dt.timedelta(days=1)
        td = cur_date.isoformat()
        ts = int(dt.datetime(cur_date.year, cur_date.month, cur_date.day, 21, 0, tzinfo=dt.timezone.utc).timestamp())

        r_m = float(rng.normal(0.0003, 0.011))
        r_a = beta_true * r_m + float(rng.normal(0.0001, 0.012))

        o_m = px_m * math.exp(0.35 * r_m + float(rng.normal(0.0, 0.002)))
        c_m = px_m * math.exp(r_m)
        h_m = max(o_m, c_m) * (1.0 + abs(float(rng.normal(0.004, 0.002))))
        l_m = min(o_m, c_m) * (1.0 - abs(float(rng.normal(0.004, 0.002))))

        o_a = px_a * math.exp(0.35 * r_a + float(rng.normal(0.0, 0.003)))
        c_a = px_a * math.exp(r_a)
        h_a = max(o_a, c_a) * (1.0 + abs(float(rng.normal(0.007, 0.003))))
        l_a = min(o_a, c_a) * (1.0 - abs(float(rng.normal(0.007, 0.003))))

        spy_bars.append(
            {
                "trade_date": td,
                "timestampUtcSec": ts,
                "open": o_m,
                "high": h_m,
                "low": l_m,
                "close": c_m,
                "volume": 50_000_000.0,
                "bar_closed": True,
                "effective_avail_utc": ts,
                "emit_utc": ts,
            }
        )
        asset_bars.append(
            {
                "trade_date": td,
                "timestampUtcSec": ts,
                "open": o_a,
                "high": h_a,
                "low": l_a,
                "close": c_a,
                "volume": 2_500_000.0,
                "bar_closed": True,
                "effective_avail_utc": ts,
                "emit_utc": ts,
            }
        )
        px_m = c_m
        px_a = c_a
        cur_date += dt.timedelta(days=1)

    return asset_bars, spy_bars


def _independent_ref_symbol_bundle(
    asset_bars: Sequence[Mapping[str, Any]],
    spy_bars: Sequence[Mapping[str, Any]],
    *,
    t: int,
    horizon: int,
    beta_window: int = 60,
    beta_min_obs: int = 40,
    beta_shrinkage: float = 0.70,
    beta_prior: float = 1.0,
    beta_clip: tuple[float, float] = (0.25, 2.50),
) -> dict[str, float]:
    """Explicit independent reference for DR-3 v2 5 features, shrinkage beta_hat, and targets at bar t."""
    n = len(asset_bars)
    assert len(spy_bars) == n
    c_a = [float(b["close"]) for b in asset_bars]
    o_a = [float(b["open"]) for b in asset_bars]
    h_a = [float(b["high"]) for b in asset_bars]
    l_a = [float(b["low"]) for b in asset_bars]
    c_m = [float(b["close"]) for b in spy_bars]

    # 1, 2, 4: lagged excess log returns
    rs20 = math.log(c_a[t] / c_a[t - 20]) - math.log(c_m[t] / c_m[t - 20])
    rs5 = math.log(c_a[t] / c_a[t - 5]) - math.log(c_m[t] / c_m[t - 5])
    rev2 = -(math.log(c_a[t] / c_a[t - 2]) - math.log(c_m[t] / c_m[t - 2]))

    # 3: (close - EMA20) / ATR14 (SMA-seeded EMA20, Wilder-seeded ATR14)
    ema = sum(c_a[:20]) / 20.0
    alpha = 2.0 / 21.0
    for k in range(20, t + 1):
        ema = alpha * c_a[k] + (1.0 - alpha) * ema

    trs = [0.0] * (t + 1)
    for k in range(1, t + 1):
        trs[k] = max(h_a[k] - l_a[k], abs(h_a[k] - c_a[k - 1]), abs(l_a[k] - c_a[k - 1]))
    atr = sum(trs[1:15]) / 14.0
    for k in range(15, t + 1):
        atr = (13.0 * atr + trs[k]) / 14.0
    dist_ema20_atr = (c_a[t] - ema) / atr

    # 5: ln(RV5 / RV60) via GK + overnight daily variance
    gk_coeff = 2.0 * math.log(2.0) - 1.0
    gk_vars: list[float] = [math.nan]
    for k in range(1, t + 1):
        l_on = math.log(o_a[k] / c_a[k - 1])
        l_hl = math.log(h_a[k] / l_a[k])
        l_co = math.log(c_a[k] / o_a[k])
        v = l_on * l_on + 0.5 * l_hl * l_hl - gk_coeff * l_co * l_co
        gk_vars.append(max(0.0, v))
    rv5 = math.sqrt(sum(gk_vars[t - 4 : t + 1]) / 5.0)
    rv60 = math.sqrt(sum(gk_vars[t - 59 : t + 1]) / 60.0)
    vol_regime_z = math.log(rv5 / rv60)

    # Trailing 60-session OLS beta + shrinkage
    s_start = max(1, t - beta_window + 1)
    ri_list = [math.log(c_a[k] / c_a[k - 1]) for k in range(s_start, t + 1)]
    rm_list = [math.log(c_m[k] / c_m[k - 1]) for k in range(s_start, t + 1)]
    assert len(ri_list) >= beta_min_obs
    mu_i = sum(ri_list) / len(ri_list)
    mu_m = sum(rm_list) / len(rm_list)
    cov_im = sum((ri - mu_i) * (rm - mu_m) for ri, rm in zip(ri_list, rm_list))
    var_m = sum((rm - mu_m) ** 2 for rm in rm_list)
    b_ols = cov_im / var_m
    b_shr = beta_shrinkage * b_ols + (1.0 - beta_shrinkage) * beta_prior
    b_hat = max(beta_clip[0], min(beta_clip[1], b_shr))

    ri_h = math.log(c_a[t + horizon] / c_a[t])
    rm_h = math.log(c_m[t + horizon] / c_m[t])
    r_exc = ri_h - rm_h
    r_alpha = ri_h - b_hat * rm_h

    return {
        "rs_spy_20d": rs20,
        "rs_spy_5d": rs5,
        "dist_ema20_atr": dist_ema20_atr,
        "excess_2d_rev": rev2,
        "vol_regime_z": vol_regime_z,
        "beta_ols": b_ols,
        "beta_hat": b_hat,
        "r_exc": r_exc,
        "y_exc": 1.0 if r_exc > 0.0 else (0.0 if r_exc < 0.0 else math.nan),
        "r_alpha": r_alpha,
        "y_alpha": 1.0 if r_alpha > 0.0 else (0.0 if r_alpha < 0.0 else math.nan),
    }


def _pearson_corr_matrix(mat: np.ndarray) -> np.ndarray:
    centered = mat - np.mean(mat, axis=0, keepdims=True)
    norms = np.sqrt(np.sum(centered * centered, axis=0))
    unit = centered / norms[None, :]
    return unit.T @ unit


def _collect_recursive_pvalues(obj: Any, path: str = "") -> list[tuple[str, float]]:
    """Recursively locate bootstrap/circular-shift/multiplicity p-values in a report JSON tree."""
    found: list[tuple[str, float]] = []
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            k_str = str(k)
            k_low = k_str.lower()
            child = f"{path}.{k_str}" if path else k_str
            if k_low in (
                "p_lower",
                "p_consistent",
                "p_upper",
                "p_boot",
                "p_bootstrap",
                "p_value_boot",
                "p_circ_shift",
                "p_circular_shift",
                "p_value_circular_shift",
                "circular_shift_p_value",
                "p_mcs",
                "p_rw",
                "p_rw_32_estimand",
                "p_rw_64",
                "p_rw_64_raw",
                "p_rw_64_vs_const050",
                "p_romano_wolf",
                "p_romano_wolf_64",
                "p_romano_wolf_64_raw",
                "p_raw",
                "p_adjusted",
            ):
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    found.append((child, float(v)))
            elif k_low in ("p_value", "p_value_greater", "p_value_two_sided") and any(
                tag in path.lower()
                for tag in ("bootstrap", "circular_shift", "circ_shift", "spa", "mcs", "romano_wolf")
            ):
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    found.append((child, float(v)))
            elif k_low in ("raw_p_values", "adjusted_p_values", "p_values", "p_rw_64_by_baseline") and isinstance(
                v, Mapping
            ):
                for sub_k, sub_v in v.items():
                    if isinstance(sub_v, (int, float)) and not isinstance(sub_v, bool):
                        found.append((f"{child}[{sub_k}]", float(sub_v)))
            else:
                found.extend(_collect_recursive_pvalues(v, child))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            found.extend(_collect_recursive_pvalues(item, f"{path}[{idx}]"))
    return found


# ---------------------------------------------------------------------------
# Module-Scoped Fixtures (keep total suite fast, << 30s)
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def real_v2_dataset() -> LoadedV2MarketNeutralDataset:
    return load_v2_market_neutral_dataset(
        data_root=default_oracle_data_root(),
        phase="EXPLORATORY",
        sealed_holdout_start=SEALED_HOLDOUT_START,
        sealed_holdout_end=SEALED_HOLDOUT_END,
        allow_holdout=False,
    )


@pytest.fixture(scope="module")
def real_v2_bundles(
    real_v2_dataset: LoadedV2MarketNeutralDataset,
) -> Mapping[str, SymbolCausalBundle]:
    return precompute_v2_symbol_bundles(real_v2_dataset, horizons=V2_HORIZONS)


FAST_US_SUBSET: tuple[str, ...] = ("QQQ", "NVDA", "AAPL", "XLF", "SIVB", "TWTR", "ATVI", "MSFT")


@pytest.fixture(scope="module")
def real_v2_us_subset_dataset() -> LoadedV2MarketNeutralDataset:
    """Fast 8-symbol real US subset (5 active + 3 delisted) keeping live 16-cell suite << 30s.
    Full 43-symbol US_FULL_EX_SPY cell invariants are also verified exhaustively on the real on-disk report."""
    return load_v2_market_neutral_dataset(
        data_root=default_oracle_data_root(),
        phase="EXPLORATORY",
        sealed_holdout_start=SEALED_HOLDOUT_START,
        sealed_holdout_end=SEALED_HOLDOUT_END,
        allow_holdout=False,
        symbols_filter=FAST_US_SUBSET,
    )


@pytest.fixture(scope="module")
def real_v2_all_cells(
    real_v2_dataset: LoadedV2MarketNeutralDataset,
    real_v2_bundles: Mapping[str, SymbolCausalBundle],
    real_v2_us_subset_dataset: LoadedV2MarketNeutralDataset,
) -> dict[tuple[str, str, int], V2CellEvaluationResult]:
    out: dict[tuple[str, str, int], V2CellEvaluationResult] = {}
    for est in V2_ESTIMANDS:
        for h in V2_HORIZONS:
            # Full 12-symbol ADR_DUAL live across all estimands & horizons
            out[(est, "ADR_DUAL", h)] = evaluate_v2_cell(
                real_v2_dataset,
                est,
                "ADR_DUAL",
                h,
                precomputed_bundles=real_v2_bundles,
            )
            # Representative 8-symbol (incl. delisted SIVB/TWTR/ATVI) US_FULL_EX_SPY live across all estimands & horizons
            out[(est, "US_FULL_EX_SPY", h)] = evaluate_v2_cell(
                real_v2_us_subset_dataset,
                est,
                "US_FULL_EX_SPY",
                h,
                precomputed_bundles=real_v2_bundles,
            )
    return out


# ---------------------------------------------------------------------------
# 1. Exploratory Manifest Schema & Tamper Detection
# ---------------------------------------------------------------------------


def test_exploratory_manifest_schema_dual_seals_and_tamper_detection(tmp_path: Path) -> None:
    """Verify dr3_v2_exploratory_manifest.json satisfies all 20 DR-7 fields, EXPLORATORY phase,
    DR-3 ownership, dual SHA-256 seals, and deterministic tamper/NaN/owner/phase rejection."""
    assert MANIFEST_PATH.is_file(), f"Missing DR-3 v2 exploratory manifest at {MANIFEST_PATH}"

    raw_text = MANIFEST_PATH.read_text(encoding="utf-8")
    raw_json = json.loads(raw_text, parse_constant=_strict_no_nan_constant)
    dumped = json.dumps(raw_json, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped and "Infinity" not in dumped
    _assert_no_local_paths_or_secrets(raw_text, "dr3_v2_exploratory_manifest.json")

    loaded = load_dr3_v2_exploratory_manifest(MANIFEST_PATH, require_seals=True)

    # All 20 mandatory ExperimentManifest fields
    canonical = loaded.manifest.to_canonical_dict()
    assert set(canonical.keys()) == set(REQUIRED_MANIFEST_FIELDS)
    assert len(canonical) == 20

    # Core identity, phase, universe, candidate/baseline models, features, horizons, MRE
    assert loaded.phase == "EXPLORATORY"
    assert loaded.manifest.phase == "EXPLORATORY"
    assert loaded.owner_engine == "DR-3"
    assert loaded.manifest.experiment_id == "dr3_v2_market_neutral_exploratory"
    assert loaded.manifest.universe_id == "US_FULL_EX_SPY_AND_ADR_DUAL"
    assert loaded.manifest.universe_selection_mode == "RETROSPECTIVE_QUOTA"
    assert loaded.universe_partitions == ("US_FULL_EX_SPY", "ADR_DUAL", "BYMA_LITE")
    assert loaded.candidate_model_ids == EXPECTED_CANDIDATES
    assert len(loaded.candidate_model_ids) == 4
    assert loaded.baseline_model_ids == EXPECTED_BASELINES
    assert len(loaded.baseline_model_ids) == 3
    assert loaded.manifest.feature_ids == EXPECTED_FEATURES
    assert len(loaded.manifest.feature_ids) == 5
    assert loaded.estimands == ("EXCESS_SIMPLE", "BETA_HEDGED")
    assert loaded.manifest.horizon_bars == 5
    assert loaded.horizons == EXPECTED_HORIZONS
    assert loaded.minimum_relevant_effect == 0.005
    assert int(loaded.hyperparameter_space_spec["search_budget_trials"]) == 8
    assert loaded.nominal_alpha == 0.05
    assert loaded.target_power == 0.80
    assert loaded.manifest.random_seed == 42
    assert loaded.manifest.train_window == ("2021-01-15", "2023-12-29")
    assert loaded.manifest.validation_window == ("2024-01-02", "2026-05-27")
    assert loaded.manifest.sealed_holdout == (SEALED_HOLDOUT_START, SEALED_HOLDOUT_END)
    assert loaded.governance_flags["exploratory_only"] is True
    assert loaded.governance_flags["implement_authorized"] is False
    assert loaded.governance_flags["is_holdout_consumed"] is False
    assert loaded.governance_flags["sealed_holdout_access_forbidden"] is True
    assert len(loaded.data_snapshot_version) == 64
    assert len(loaded.code_git_commit_sha) == 40

    # Verify independent recomputation of both manifest_sha256 and envelope_sha256
    assert len(loaded.manifest_sha256) == 64
    assert len(loaded.envelope_sha256) == 64
    assert loaded.manifest_sha256 == raw_json["manifest_sha256"]
    assert loaded.envelope_sha256 == raw_json["envelope_sha256"]
    assert loaded.manifest_sha256 == loaded.manifest.canonical_sha256()
    env_no_seal = {k: v for k, v in raw_json.items() if k != "envelope_sha256"}
    assert compute_report_sha256(env_no_seal) == loaded.envelope_sha256

    # Tamper 1: modify field without updating envelope SHA
    tampered_ext = copy.deepcopy(raw_json)
    tampered_ext["nominal_alpha"] = 0.25
    p1 = tmp_path / "tampered_ext.json"
    p1.write_text(json.dumps(tampered_ext, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        load_dr3_v2_exploratory_manifest(p1, require_seals=True)

    # Tamper 2: modify core 20-field value + recompute envelope SHA (stale manifest_sha256)
    tampered_core = copy.deepcopy(raw_json)
    tampered_core["random_seed"] = 999
    tampered_core_env = _resign_manifest_envelope(tampered_core, resign_core_manifest=False)
    p2 = tmp_path / "tampered_core.json"
    p2.write_text(json.dumps(tampered_core_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        load_dr3_v2_exploratory_manifest(p2, require_seals=True)

    # Tamper 3: missing envelope_sha256 / missing manifest_sha256
    no_env = copy.deepcopy(raw_json)
    no_env.pop("envelope_sha256")
    p3 = tmp_path / "no_env.json"
    p3.write_text(json.dumps(no_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="envelope_sha256"):
        load_dr3_v2_exploratory_manifest(p3, require_seals=True)

    no_man = copy.deepcopy(raw_json)
    no_man.pop("manifest_sha256")
    no_man_env = _resign_manifest_envelope(no_man, resign_core_manifest=False)
    p4 = tmp_path / "no_man.json"
    p4.write_text(json.dumps(no_man_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="manifest_sha256"):
        load_dr3_v2_exploratory_manifest(p4, require_seals=True)

    # Tamper 4: inject NaN / Infinity / -Infinity non-finite JSON tokens
    for bad_token in ("NaN", "Infinity", "-Infinity"):
        bad_text = raw_text.replace('"nominal_alpha": 0.05', f'"nominal_alpha": {bad_token}', 1)
        assert bad_token in bad_text
        p_nan = tmp_path / f"bad_{bad_token.replace('-', 'neg')}.json"
        p_nan.write_text(bad_text, encoding="utf-8")
        with pytest.raises(ManifestValidationError, match="non-finite"):
            load_dr3_v2_exploratory_manifest(p_nan, require_seals=True)

    # Tamper 5: wrong owner_engine != 'DR-3' even when resealed
    wrong_owner = copy.deepcopy(raw_json)
    wrong_owner["owner_engine"] = "DR-1"
    wrong_owner_env = _resign_manifest_envelope(wrong_owner, resign_core_manifest=False)
    p5 = tmp_path / "wrong_owner.json"
    p5.write_text(json.dumps(wrong_owner_env, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="owner_engine"):
        load_dr3_v2_exploratory_manifest(p5, require_seals=True)

    # Tamper 6: wrong phase != 'EXPLORATORY' even when BOTH seals are recomputed
    for bad_phase in ("CONFIRMATORY", "HOLD_OUT_EVALUATION"):
        wrong_phase = copy.deepcopy(raw_json)
        wrong_phase["phase"] = bad_phase
        wrong_phase_env = _resign_manifest_envelope(wrong_phase, resign_core_manifest=True)
        p_ph = tmp_path / f"wrong_phase_{bad_phase}.json"
        p_ph.write_text(json.dumps(wrong_phase_env, sort_keys=True, allow_nan=False), encoding="utf-8")
        with pytest.raises(ManifestValidationError, match="EXPLORATORY"):
            load_dr3_v2_exploratory_manifest(p_ph, require_seals=True)

    # Tamper 7: forbidden governance flags even when resealed
    for flag_key, bad_val in (
        ("implement_authorized", True),
        ("is_holdout_consumed", True),
        ("exploratory_only", False),
    ):
        bad_gov = copy.deepcopy(raw_json)
        bad_gov["governance_flags"][flag_key] = bad_val
        bad_gov_env = _resign_manifest_envelope(bad_gov, resign_core_manifest=False)
        p_gov = tmp_path / f"bad_gov_{flag_key}.json"
        p_gov.write_text(json.dumps(bad_gov_env, sort_keys=True, allow_nan=False), encoding="utf-8")
        with pytest.raises(ManifestValidationError, match=flag_key):
            load_dr3_v2_exploratory_manifest(p_gov, require_seals=True)


# ---------------------------------------------------------------------------
# 2. Strict Sealed-Holdout Barrier (0 rows in 2026-05-28 .. 2026-11-24) & DAG
# ---------------------------------------------------------------------------


def test_sealed_holdout_barrier_zero_rows_and_breach_rejection(
    real_v2_dataset: LoadedV2MarketNeutralDataset,
) -> None:
    """Verify 0 holdout bars/splits/ORATS rows enter EXPLORATORY, SPY is excluded from targets
    (43 US_FULL_EX_SPY, 12 ADR_DUAL, BYMA_LITE DATA_UNAVAILABLE), and injecting a 2026-05-28
    bar raises HoldoutBarrierBreachError."""
    prereg = load_dr3_v2_exploratory_manifest(MANIFEST_PATH, require_seals=True)
    ds = real_v2_dataset
    hb = ds.holdout_audit
    base_summary = ds.base_dataset.audit_summary

    assert ds.pit_valid is True
    assert ds.spy_pit_report.valid is True
    assert ds.data_snapshot_sha256 == prereg.data_snapshot_version
    assert base_summary.selection_mode == "RETROSPECTIVE_QUOTA"
    assert (
        base_summary.rows_admitted
        + base_summary.rows_quarantined
        + base_summary.holdout_rows_excluded
        == base_summary.rows_total
    )

    # Exact universe counts & SPY strictly excluded from all target universes
    assert len(ds.assets_by_universe["US_FULL_EX_SPY"]) == 43
    assert len(ds.symbols_by_universe["US_FULL_EX_SPY"]) == 43
    assert len(ds.assets_by_universe["ADR_DUAL"]) == 12
    assert len(ds.symbols_by_universe["ADR_DUAL"]) == 12
    assert len(ds.assets_by_universe["BYMA_LITE"]) == 0
    assert ds.universe_status["US_FULL_EX_SPY"] == "EVALUATED"
    assert ds.universe_status["ADR_DUAL"] == "EVALUATED"
    assert ds.universe_status["BYMA_LITE"] == "DATA_UNAVAILABLE"
    for uni in V2_UNIVERSES_ALL:
        assert "SPY" not in ds.symbols_by_universe[uni]
    assert ds.spy_series.symbol == "SPY"
    assert len(ds.spy_series.bars) > 1000
    assert ds.to_audit_dict()["spy_excluded_from_targets"] is True

    # Explicit holdout barrier audit: 0 holdout bars, 0 holdout splits, 0 ORATS IV30 rows
    assert hb.phase == "EXPLORATORY"
    assert hb.sealed_holdout_start == SEALED_HOLDOUT_START
    assert hb.sealed_holdout_end == SEALED_HOLDOUT_END
    assert hb.holdout_authorized is False
    assert hb.ohlcv_holdout_bars_loaded == 0
    assert hb.spy_holdout_bars_loaded == 0
    assert hb.splits_holdout_events_loaded == 0
    assert hb.orats_iv30_rows_loaded == 0
    assert hb.orats_iv30_holdout_rows_loaded == 0
    assert hb.ohlcv_holdout_rows_excluded_on_disk > 0
    assert hb.max_ohlcv_trade_date is not None and hb.max_ohlcv_trade_date < SEALED_HOLDOUT_START
    assert hb.max_ohlcv_trade_date <= "2026-05-27"
    assert hb.max_spy_trade_date is not None and hb.max_spy_trade_date < SEALED_HOLDOUT_START
    assert hb.max_spy_trade_date <= "2026-05-27"
    assert len(hb.holdout_barrier_result.holdout_indices) == 0

    # Exhaustive row-level scan over SPY, US_FULL_EX_SPY, and ADR_DUAL
    for bar in ds.spy_series.bars:
        assert str(bar["trade_date"]) < SEALED_HOLDOUT_START
        assert bar["bar_closed"] is True
        assert int(bar["effective_avail_utc"]) <= int(bar["emit_utc"])
    for uni in V2_UNIVERSES_EVALUATED:
        for asset in ds.assets_by_universe[uni]:
            for bar in asset.bars:
                assert str(bar["trade_date"]) < SEALED_HOLDOUT_START
                assert bar["bar_closed"] is True
                assert int(bar["effective_avail_utc"]) <= int(bar["emit_utc"])

    # Filtered load without 'SPY' auto-loads SPY benchmark yet keeps SPY out of targets
    sub_ds = load_v2_market_neutral_dataset(
        data_root=default_oracle_data_root(),
        phase="EXPLORATORY",
        sealed_holdout_start=SEALED_HOLDOUT_START,
        allow_holdout=False,
        symbols_filter=("AAPL", "GGAL"),
    )
    assert sub_ds.spy_series.symbol == "SPY"
    assert sub_ds.symbols_by_universe["US_FULL_EX_SPY"] == ("AAPL",)
    assert sub_ds.symbols_by_universe["ADR_DUAL"] == ("GGAL",)
    assert "SPY" not in sub_ds.symbols_by_universe["US_FULL_EX_SPY"]

    # Breach checks: injecting a 2026-05-28 bar under phase='EXPLORATORY' MUST raise HoldoutBarrierBreachError
    with pytest.raises(HoldoutBarrierBreachError):
        audit_v2_holdout_barrier(
            ["2026-05-26", "2026-05-27", "2026-05-28"],
            sealed_holdout_start=SEALED_HOLDOUT_START,
            phase="EXPLORATORY",
            allow_holdout=False,
        )

    with pytest.raises(HoldoutBarrierBreachError):
        audit_v2_holdout_barrier(
            [{"trade_date": "2026-05-27"}, {"trade_date": "2026-05-28"}],
            sealed_holdout_start=SEALED_HOLDOUT_START,
            phase="EXPLORATORY",
            allow_holdout=True,
        )

    ts_27 = int(dt.datetime(2026, 5, 27, 20, 0, tzinfo=dt.timezone.utc).timestamp())
    ts_28 = int(dt.datetime(2026, 5, 28, 20, 0, tzinfo=dt.timezone.utc).timestamp())
    ok_bar = {
        "trade_date": "2026-05-27",
        "timestampUtcSec": ts_27,
        "open": 100.0,
        "high": 101.0,
        "low": 99.0,
        "close": 100.5,
        "volume": 1000.0,
    }
    ho_bar = {
        "trade_date": "2026-05-28",
        "timestampUtcSec": ts_28,
        "open": 100.5,
        "high": 102.0,
        "low": 100.0,
        "close": 101.5,
        "volume": 1000.0,
    }
    with pytest.raises(HoldoutBarrierBreachError):
        compute_symbol_causal_features_and_targets(
            [ok_bar, ho_bar],
            [ok_bar],
            horizons=(2,),
            symbol="BREACH_ASSET",
            sealed_holdout_start=SEALED_HOLDOUT_START,
            phase="EXPLORATORY",
        )
    with pytest.raises(HoldoutBarrierBreachError):
        compute_symbol_causal_features_and_targets(
            [ok_bar],
            [ok_bar, ho_bar],
            horizons=(2,),
            symbol="BREACH_SPY",
            sealed_holdout_start=SEALED_HOLDOUT_START,
            phase="EXPLORATORY",
        )

    # allow_holdout=True and fail_on_holdout_rows_in_file=True both raise HoldoutBarrierBreachError
    with pytest.raises(HoldoutBarrierBreachError):
        load_v2_market_neutral_dataset(
            data_root=default_oracle_data_root(),
            phase="EXPLORATORY",
            sealed_holdout_start=SEALED_HOLDOUT_START,
            allow_holdout=True,
            symbols_filter=("AAPL",),
        )
    with pytest.raises(HoldoutBarrierBreachError):
        load_v2_market_neutral_dataset(
            data_root=default_oracle_data_root(),
            phase="EXPLORATORY",
            sealed_holdout_start=SEALED_HOLDOUT_START,
            allow_holdout=False,
            symbols_filter=("AAPL",),
            fail_on_holdout_rows_in_file=True,
        )


def test_feature_dag_valid_and_package_exports() -> None:
    """Verify Kahn DAG is acyclic/valid with zero downstream-to-primary edges and exports coexist."""
    dag_res = verify_dr3_v2_feature_dag()
    assert dag_res.valid is True
    assert dag_res.errors == ()
    assert dag_res.cycle_nodes == ()
    topo = set(dag_res.topological_order)
    for fid in (*V2_RAW_FEATURE_IDS, *V2_FEATURE_IDS, *V2_CANDIDATE_MODEL_IDS, "SIMPLE_RS_SPY_1F"):
        assert fid in topo, f"Missing {fid!r} from DR-3 v2 topological order"

    # Both v1 and v2 symbols exported cleanly from directional_swing
    assert hasattr(directional_swing, "evaluate_swing_directional_series")
    assert hasattr(directional_swing, "load_pit_empirical_dataset")
    assert hasattr(directional_swing, "evaluate_v2_cell")
    assert hasattr(directional_swing, "load_dr3_v2_exploratory_manifest")
    assert V2_GOVERNANCE_META["regimeTag"] == "EXPERIMENT_ONLY"
    assert V2_GOVERNANCE_META["executionAuthorized"] is False
    assert V2_GOVERNANCE_META["implementAuthorized"] is False
    assert V2_GOVERNANCE_META["isHoldoutConsumed"] is False
    assert V2_GOVERNANCE_META["usedSealedHoldout"] is False


# ---------------------------------------------------------------------------
# 3. Exact Joint Symbol + SPY Causal Truncation & Independent Math Reference
# ---------------------------------------------------------------------------


def test_joint_symbol_spy_causal_truncation_exact_zero_real_symbols(
    real_v2_dataset: LoadedV2MarketNeutralDataset,
) -> None:
    """Perturb future bars[t+1..] of BOTH target symbol and SPY simultaneously on active & delisted
    real symbols and assert max_abs_diff == 0.0 across all 5 causal features and beta_hat."""
    # 1. Built-in audit across all 10 required real symbols (incl. delisted SIVB, TWTR, ATVI)
    audit = run_joint_symbol_spy_truncation_audit(
        real_v2_dataset,
        n_cuts_per_symbol=3,
        tol=0.0,
    )
    assert audit.all_passed is True
    assert audit.max_abs_diff == 0.0
    assert audit.tol == 0.0
    assert len(audit.symbols_checked) >= 10
    assert set(V2_TRUNCATION_REQUIRED_SYMBOLS).issubset(set(audit.symbols_checked))
    assert {"SIVB", "TWTR", "ATVI"}.issubset(set(audit.delisted_symbols_checked))
    for sym, res in audit.results_by_symbol.items():
        assert res.passed is True, f"{sym} failed joint truncation audit"
        assert res.max_abs_diff == 0.0, f"{sym} max_abs_diff={res.max_abs_diff}"
        assert res.nan_mask_identical is True, f"{sym} NaN mask differed"
        assert all(c.perturbed_future_checked for c in res.checks)

    # 2. Independent direct perturbation check (10x jump, 0.08x crash, invalid negative/NaN) + immutability
    by_sym = {
        a.symbol: a
        for uni in V2_UNIVERSES_EVALUATED
        for a in real_v2_dataset.assets_by_universe[uni]
    }
    spy_bars_orig = [dict(b) for b in real_v2_dataset.spy_series.bars]
    spy_snapshot = copy.deepcopy(spy_bars_orig)

    check_syms = ("QQQ", "NVDA", "GGAL", "SIVB", "TWTR")
    for sym in check_syms:
        asset_bars_orig = [dict(b) for b in by_sym[sym].bars]
        asset_snapshot = copy.deepcopy(asset_bars_orig)
        asset_by_date = {str(b["trade_date"]): b for b in asset_bars_orig}
        max_dt = max(asset_by_date.keys())
        paired = [
            (dict(sb), dict(asset_by_date[str(sb["trade_date"])]) if str(sb["trade_date"]) in asset_by_date else None)
            for sb in spy_bars_orig
            if str(sb["trade_date"]) <= max_dt
        ]
        n_tot = len(paired)
        cuts = sorted({max(70, n_tot // 3), max(120, (2 * n_tot) // 3), n_tot - 5})
        cuts = [c for c in cuts if 65 <= c < n_tot]
        assert len(cuts) >= 2

        def _compute_6col(seq: Sequence[tuple[dict[str, Any], dict[str, Any] | None]]) -> np.ndarray:
            out = np.full((len(seq), 6), np.nan, dtype=np.float64)
            sub_spy = [p[0] for p in seq]
            sub_asset: list[dict[str, Any]] = []
            pos_list: list[int] = []
            for pos, (_, ab) in enumerate(seq):
                if ab is not None:
                    sub_asset.append(ab)
                    pos_list.append(pos)
            if not sub_asset:
                return out
            bnd = compute_symbol_causal_features_and_targets(
                sub_asset,
                sub_spy,
                horizons=(),
                symbol=sym,
                sealed_holdout_start=SEALED_HOLDOUT_START,
                phase="EXPLORATORY",
            )
            idx_arr = np.asarray(pos_list, dtype=np.int64)
            out[idx_arr, :5] = bnd.raw_features
            out[idx_arr, 5] = bnd.beta_hat
            return out

        def _brutal_10x_perturb(
            seq: Sequence[tuple[dict[str, Any], dict[str, Any] | None]],
            cut: int,
        ) -> list[tuple[dict[str, Any], dict[str, Any] | None]]:
            out: list[tuple[dict[str, Any], dict[str, Any] | None]] = []
            for idx, (sb, ab) in enumerate(seq):
                if idx < cut:
                    out.append((dict(sb), None if ab is None else dict(ab)))
                else:
                    mode = (idx - cut) % 3
                    new_sb = dict(sb)
                    new_ab = None if ab is None else dict(ab)
                    if mode == 0:
                        for row, m in ((new_sb, 10.0), (new_ab, 10.5)):
                            if row is not None:
                                row["open"] = float(row["open"]) * m
                                row["close"] = float(row["close"]) * (m * 1.07)
                                row["high"] = max(float(row["high"]) * (m * 1.2), row["open"], row["close"])
                                row["low"] = min(float(row["low"]) * (m * 0.8), row["open"], row["close"])
                                row["volume"] = float(row["volume"]) * 12.0 + 100_000.0
                    elif mode == 1:
                        for row, m in ((new_sb, 0.08), (new_ab, 0.09)):
                            if row is not None:
                                row["open"] = float(row["open"]) * m
                                row["close"] = float(row["close"]) * (m * 0.92)
                                row["high"] = max(float(row["high"]) * (m * 1.1), row["open"], row["close"])
                                row["low"] = min(float(row["low"]) * (m * 0.85), row["open"], row["close"])
                                row["volume"] = 0.0
                    else:
                        new_sb["close"] = math.nan
                        if new_ab is not None:
                            new_ab["close"] = -5.0
                    out.append((new_sb, new_ab))
            return out

        full_mat = _compute_6col(paired)
        assert int(np.sum(np.all(np.isfinite(full_mat[: cuts[0]]), axis=1))) >= 5
        res = causal_replay_and_truncation_test(
            _compute_6col,
            paired,
            cuts,
            tol=0.0,
            perturb_future_fn=_brutal_10x_perturb,
        )
        assert res.passed is True, f"{sym} failed custom brutal 10x/0.08x/NaN future perturbation"
        assert res.max_abs_diff == 0.0
        assert res.nan_mask_identical is True
        assert asset_bars_orig == asset_snapshot, f"{sym} asset bars were mutated"

    assert spy_bars_orig == spy_snapshot, "SPY bars were mutated"


def test_independent_feature_beta_target_reference_and_leak_detection() -> None:
    """Verify all 5 features, shrinkage beta_hat (incl. clip bounds), targets, tie exclusion,
    misaligned resolve exclusion against independent math reference (1e-9), and leak detector."""
    asset_bars, spy_bars = _generate_synthetic_paired_bars(n_bars=140, seed=20261203, beta_true=1.35)
    bundle = compute_symbol_causal_features_and_targets(
        asset_bars,
        spy_bars,
        horizons=(2, 5, 10, 15),
        symbol="SYNTH_REF",
        sealed_holdout_start=SEALED_HOLDOUT_START,
        phase="EXPLORATORY",
    )

    # Check warmup NaNs (zero NaN-hiding fallbacks)
    assert np.all(np.isnan(bundle.raw_features[:20, 0]))  # rs_spy_20d needs t >= 20
    assert np.all(np.isnan(bundle.raw_features[:5, 1]))   # rs_spy_5d needs t >= 5
    assert np.all(np.isnan(bundle.raw_features[:19, 2]))  # EMA20 needs t >= 19
    assert np.all(np.isnan(bundle.raw_features[:2, 3]))   # excess_2d_rev needs t >= 2
    assert np.all(np.isnan(bundle.raw_features[:60, 4]))  # RV60 needs t >= 60
    assert np.all(np.isnan(bundle.beta_hat[:40]))         # beta_min_obs = 40

    # Independent reference match to 1e-9 across both early-window and full-window indices
    for t in (60, 75, 95, 115):
        ref = _independent_ref_symbol_bundle(asset_bars, spy_bars, t=t, horizon=5)
        assert bundle.raw_features[t, 0] == pytest.approx(ref["rs_spy_20d"], rel=1e-9, abs=1e-9)
        assert bundle.raw_features[t, 1] == pytest.approx(ref["rs_spy_5d"], rel=1e-9, abs=1e-9)
        assert bundle.raw_features[t, 2] == pytest.approx(ref["dist_ema20_atr"], rel=1e-9, abs=1e-9)
        assert bundle.raw_features[t, 3] == pytest.approx(ref["excess_2d_rev"], rel=1e-9, abs=1e-9)
        assert bundle.raw_features[t, 4] == pytest.approx(ref["vol_regime_z"], rel=1e-9, abs=1e-9)
        assert bundle.beta_ols[t] == pytest.approx(ref["beta_ols"], rel=1e-9, abs=1e-9)
        assert bundle.beta_hat[t] == pytest.approx(ref["beta_hat"], rel=1e-9, abs=1e-9)

        tgt5 = bundle.targets_by_horizon[5]
        assert tgt5.resolve_dates[t] == asset_bars[t + 5]["trade_date"]
        assert tgt5.r_excess_simple[t] == pytest.approx(ref["r_exc"], rel=1e-9, abs=1e-9)
        assert tgt5.y_excess_simple[t] == ref["y_exc"]
        assert tgt5.r_beta_hedged[t] == pytest.approx(ref["r_alpha"], rel=1e-9, abs=1e-9)
        assert tgt5.y_beta_hedged[t] == ref["y_alpha"]

    # Beta shrinkage clipping check: beta_true = 6.0 -> clipped at 2.50; beta_true = -2.0 -> clipped at 0.25
    hi_a, hi_m = _generate_synthetic_paired_bars(n_bars=90, seed=11, beta_true=6.0)
    lo_a, lo_m = _generate_synthetic_paired_bars(n_bars=90, seed=12, beta_true=-2.0)
    b_hi = compute_symbol_causal_features_and_targets(hi_a, hi_m, horizons=(2,), sealed_holdout_start=None)
    b_lo = compute_symbol_causal_features_and_targets(lo_a, lo_m, horizons=(2,), sealed_holdout_start=None)
    assert np.all(b_hi.beta_hat[60:] == 2.50)
    assert np.all(b_lo.beta_hat[60:] == 0.25)

    # Exact tie exclusion (r_excess_simple == 0.0 when asset returns mirror SPY identically)
    tie_asset = copy.deepcopy(spy_bars)
    tie_bnd = compute_symbol_causal_features_and_targets(tie_asset, spy_bars, horizons=(2,), sealed_holdout_start=None)
    tgt_tie = tie_bnd.targets_by_horizon[2]
    assert tgt_tie.exact_ties_excess_simple == len(spy_bars) - 2
    assert np.all(np.isnan(tgt_tie.y_excess_simple))

    # Misaligned resolve date exclusion (drop one middle bar from asset_bars)
    gapped_asset = asset_bars[:80] + asset_bars[81:]
    gap_bnd = compute_symbol_causal_features_and_targets(gapped_asset, spy_bars, horizons=(5,), sealed_holdout_start=None)
    assert gap_bnd.targets_by_horizon[5].misaligned_resolve_excluded == 5

    # Positive control: deliberate +1-bar future leak MUST fail truncation test
    def _leaky_fn(bars: Sequence[Mapping[str, Any]]) -> np.ndarray:
        out = np.full(len(bars), np.nan, dtype=np.float64)
        for i in range(len(bars) - 1):
            out[i] = math.log(float(bars[i + 1]["close"]) / float(bars[i]["close"]))
        return out

    leak_res = causal_replay_and_truncation_test(_leaky_fn, asset_bars, [50, 90], tol=0.0)
    assert leak_res.passed is False


# ---------------------------------------------------------------------------
# 4. Zero Label Overlap, Train-Only Orthogonalizer, Calibrators & Murphy Identity
# ---------------------------------------------------------------------------


def test_all_16_cells_zero_label_overlap_embargo_and_byma_unavailable(
    real_v2_dataset: LoadedV2MarketNeutralDataset,
    real_v2_all_cells: Mapping[tuple[str, str, int], V2CellEvaluationResult],
) -> None:
    """Verify zero_label_overlap, max(resolve[train]) < min(signal[cal]), max(resolve[cal]) < min(signal[test]),
    embargo_bars >= 15 >= H across all 4 folds and all 16 evaluated cells, plus BYMA_LITE DATA_UNAVAILABLE."""
    assert len(real_v2_all_cells) == 16
    ref_oos_dates: tuple[str, ...] | None = None

    for (est, uni, h), cell in real_v2_all_cells.items():
        assert cell.status == "EVALUATED"
        assert cell.estimand == est
        assert cell.universe == uni
        assert cell.horizon_bars == h
        assert cell.round_trip_cost_bps == V2_ROUND_TRIP_COST_BPS[uni]
        assert cell.n_symbols == (len(FAST_US_SUBSET) if uni == "US_FULL_EX_SPY" else 12)
        assert "SPY" not in cell.symbols
        assert cell.n_folds == 4, f"({est}, {uni}, H={h}) expected 4 folds, got {cell.n_folds}"
        assert cell.embargo_bars >= 15 and cell.embargo_bars >= h
        assert cell.zero_label_overlap is True
        assert cell.n_oos_dates == 504
        assert len(cell.oos_dates) == 504

        if ref_oos_dates is None:
            ref_oos_dates = cell.oos_dates
        else:
            assert cell.oos_dates == ref_oos_dates, f"Synchronized oos_dates mismatch in ({est}, {uni}, H={h})"

        prev_test_end: str | None = None
        for fd in cell.folds:
            assert fd.zero_label_overlap is True
            assert fd.effective_embargo_periods >= 15
            assert fd.effective_embargo_periods >= h
            assert fd.max_train_resolve_date < fd.min_cal_signal_date
            assert fd.max_cal_resolve_date < fd.min_test_signal_date
            for win in (fd.train_window, fd.cal_window, fd.test_window):
                assert win[0] <= win[1]
                assert win[0] < SEALED_HOLDOUT_START
                assert win[1] < SEALED_HOLDOUT_START
            if prev_test_end is not None:
                assert fd.test_window[0] > prev_test_end
            prev_test_end = fd.test_window[1]

            # Market-neutral base rates should stay reasonably centered (never degenerate)
            assert 0.25 < fd.train_base_rate < 0.75
            assert 0.25 < fd.cal_base_rate < 0.75
            assert 0.25 < fd.test_base_rate < 0.75

    # BYMA_LITE strictly returns DATA_UNAVAILABLE without synthesizing rows
    byma_cell = evaluate_v2_cell(real_v2_dataset, "EXCESS_SIMPLE", "BYMA_LITE", 5)
    assert byma_cell.status == "DATA_UNAVAILABLE"
    assert byma_cell.n_symbols == 0
    assert byma_cell.n_folds == 0
    assert byma_cell.n_oos_observations == 0
    assert byma_cell.round_trip_cost_bps == 35.0
    assert math.isnan(byma_cell.oos_base_rate)


def test_orthogonalizer_strictly_train_only_cross_block_zero_and_effective_rank_gain(
    real_v2_all_cells: Mapping[tuple[str, str, int], V2CellEvaluationResult],
) -> None:
    """Verify OrthogonalizerTransform is fit strictly on train (cal/test shocks do not alter train params),
    cross-block Pearson |corr| <= 1e-10 on train, and effective_rank strictly increases after orthogonalization."""
    rng = np.random.default_rng(np.random.PCG64(9001))
    n_tr, n_ca, n_te = 300, 100, 100
    n_all = n_tr + n_ca + n_te

    # Strongly correlated multi-block features across [Axis 1], [Axis 2], [Axis 3]
    z1 = rng.normal(size=n_all)
    z2 = 0.65 * z1 + 0.75 * rng.normal(size=n_all)
    z3 = 0.80 * z1 - 0.50 * z2 + 0.35 * rng.normal(size=n_all)
    z4 = -0.60 * z1 + 0.70 * z2 + 0.40 * rng.normal(size=n_all)
    z5 = 0.55 * z1 + 0.60 * z3 - 0.45 * z4 + 0.30 * rng.normal(size=n_all)
    x_full = np.column_stack([z1, z2, z3, z4, z5])
    dates_all = [f"2023-{(i // 20) % 12 + 1:02d}-{(i % 20) + 1:02d}" for i in range(n_all)]

    x_tr = x_full[:n_tr].copy()
    x_ca = x_full[n_tr : n_tr + n_ca].copy()
    x_te = x_full[n_tr + n_ca :].copy()
    d_tr = dates_all[:n_tr]
    d_ca = dates_all[n_tr : n_tr + n_ca]

    for mode in ("train_robust_z", "cross_sectional_date_rank"):
        x_tr_snap = x_tr.copy()
        ortho_a = fit_orthogonalizer_on_train(x_tr, dates_train=d_tr, axis1_mode=mode, clip_bound=5.0)
        assert np.array_equal(x_tr, x_tr_snap), "fit_orthogonalizer_on_train mutated X_train"

        # Brutally perturb cal & test; refit on train slice must remain bit-identical
        x_full_shocked = x_full.copy()
        x_full_shocked[n_tr:] = x_full_shocked[n_tr:] * 1000.0 - 5000.0
        ortho_b = fit_orthogonalizer_on_train(
            x_full_shocked[:n_tr], dates_train=d_tr, axis1_mode=mode, clip_bound=5.0
        )
        assert ortho_a.medians == ortho_b.medians
        assert ortho_a.scales == ortho_b.scales
        assert ortho_a.beta_col2_on_axis1 == ortho_b.beta_col2_on_axis1
        assert ortho_a.beta_col3_on_axis1 == ortho_b.beta_col3_on_axis1
        assert ortho_a.beta_col4_on_axis12 == ortho_b.beta_col4_on_axis12
        assert ortho_a.resid_scales == ortho_b.resid_scales

        x_tr_out_a = ortho_a.transform(x_tr, dates=d_tr)
        x_tr_out_b = ortho_b.transform(x_full_shocked[:n_tr], dates=d_tr)
        assert float(np.max(np.abs(x_tr_out_a - x_tr_out_b))) == 0.0

        # Independent cross-block Pearson |corr| <= 1e-10 on train
        corr_after = _pearson_corr_matrix(x_tr_out_a)
        for i, j in CROSS_BLOCK_PAIRS:
            assert abs(float(corr_after[i, j])) <= 1e-10, f"mode={mode} corr({i},{j})={corr_after[i, j]}"
        assert ortho_a.max_cross_block_abs_corr_train <= 1e-10

        # Residual columns rescaled to unit sample std (ddof=1) on train
        for col_idx in (2, 3, 4):
            assert float(np.std(x_tr_out_a[:, col_idx], ddof=1)) == pytest.approx(1.0, rel=1e-12, abs=1e-12)

        # Effective rank strictly increases after orthogonalization
        assert ortho_a.effective_rank_gain_pearson > 0.5
        assert ortho_a.pearson_rank_after.n_eff_participation_ratio > ortho_a.pearson_rank_before.n_eff_participation_ratio
        assert ortho_a.effective_rank_gain_spearman is not None and ortho_a.effective_rank_gain_spearman > 0.0

        # Verify IQR standardization formula independently on col 2
        med_2 = float(np.median(x_tr[:, 2]))
        q25, q75 = np.quantile(x_tr[:, 2], [0.25, 0.75])
        expected_scale_2 = max(float(q75 - q25) / IQR_TO_STD_NORMAL_SCALE, float(np.std(x_tr[:, 2], ddof=1)), 1e-12)
        assert ortho_a.medians[2] == pytest.approx(med_2, rel=1e-12, abs=1e-12)
        assert ortho_a.scales[2] == pytest.approx(expected_scale_2, rel=1e-12, abs=1e-12)

        # Zero NaN-hiding fallback when transforming a row containing NaN
        x_ca_nan = x_ca.copy()
        x_ca_nan[3, 1] = math.nan
        out_ca = ortho_a.transform(x_ca_nan, dates=d_ca)
        assert np.all(np.isnan(out_ca[3, :]))
        assert np.all(np.isfinite(out_ca[0, :]))
        assert np.all(np.isfinite(ortho_a.transform(x_te, dates=dates_all[n_tr + n_ca :])))

    # Verify cross-block orthogonality <= 1e-10 and positive effective_rank gain on EVERY fold of ALL 16 real cells
    for key, cell in real_v2_all_cells.items():
        assert cell.mean_effective_rank_gain_pearson > 0.0, f"{key} failed positive mean effective rank gain"
        assert cell.mean_effective_rank_pearson_after > cell.mean_effective_rank_pearson_before
        for fd in cell.folds:
            assert isinstance(fd.orthogonalizer, OrthogonalizerTransform)
            assert fd.orthogonalizer.max_cross_block_abs_corr_train <= 1e-10, (
                f"{key} fold {fd.fold_id}: max_cross_block_abs_corr_train={fd.orthogonalizer.max_cross_block_abs_corr_train}"
            )
            assert fd.orthogonalizer.effective_rank_gain_pearson > 0.0, (
                f"{key} fold {fd.fold_id}: effective_rank_gain_pearson={fd.orthogonalizer.effective_rank_gain_pearson}"
            )


def test_calibrators_baselines_no_leakage_and_exact_murphy_identity(
    real_v2_all_cells: Mapping[tuple[str, str, int], V2CellEvaluationResult],
) -> None:
    """Verify all 4 calibrators and 3 baselines emit finite probabilities in [0, 1], satisfy
    exact monotonicity/clipping/shrinkage/no-leakage invariants, and exact Murphy identity <= 1e-12."""
    probe_grid = np.linspace(-6.0, 6.0, 241, dtype=np.float64)

    for (est, uni, h), cell in real_v2_all_cells.items():
        assert set(cell.probs_by_model.keys()) == set(V2_ALL_MODEL_IDS)
        assert set(cell.model_summaries.keys()) == set(V2_ALL_MODEL_IDS)
        assert np.all((cell.y_true == 0.0) | (cell.y_true == 1.0))

        # Per-fold calibrator invariants
        for fd in cell.folds:
            # Isotonic PAVA: monotonic non-decreasing and clipped in [0.01, 0.99]
            iso_vals = fd.isotonic_calibrator.predict_proba(probe_grid)
            assert np.all(np.isfinite(iso_vals))
            assert float(np.min(iso_vals)) >= 0.01 - 1e-15
            assert float(np.max(iso_vals)) <= 0.99 + 1e-15
            assert np.all(np.diff(iso_vals) >= -1e-15), f"({est},{uni},H={h}) fold {fd.fold_id} PAVA non-monotonic"

            # TempShrink: T in [1.0, 100.0] and strictly shrinks toward 0.50
            temp_val = fd.temp_shrink_calibrator.temperature
            assert 1.0 <= temp_val <= 100.0
            p_raw_grid = expit(probe_grid)
            p_tmp_grid = fd.temp_shrink_calibrator.predict_proba(probe_grid)
            assert np.all(np.abs(p_tmp_grid - 0.50) <= np.abs(p_raw_grid - 0.50) + 1e-15)

            # CAUSAL_BASE_RATE exact match to fold train_base_rate on test observations
            f_mask = cell.panel_fold_ids == fd.fold_id
            assert np.all(cell.probs_by_model["CAUSAL_BASE_RATE"][f_mask] == fd.train_base_rate)

        # Pooled test-panel probability bounds + exact shrinkage + exact Murphy identity (<= 1e-12)
        p_raw = cell.probs_by_model["v2a_ortho_raw"]
        p_iso = cell.probs_by_model["v2c_ortho_isotonic_pava"]
        p_tmp = cell.probs_by_model["v2d_ortho_temp_shrink"]
        assert float(np.min(p_iso)) >= 0.01 - 1e-15 and float(np.max(p_iso)) <= 0.99 + 1e-15
        assert np.all(np.abs(p_tmp - 0.50) <= np.abs(p_raw - 0.50) + 1e-15)
        assert np.all(cell.probs_by_model["CONST_050"] == 0.50)

        for m_id in V2_ALL_MODEL_IDS:
            p_vec = cell.probs_by_model[m_id]
            assert p_vec.shape == cell.y_true.shape
            assert np.all(np.isfinite(p_vec))
            assert float(np.min(p_vec)) >= 0.0 and float(np.max(p_vec)) <= 1.0

            summary = cell.model_summaries[m_id]
            # Verify both binned (2dp) and unrounded Murphy decompositions explicitly
            for decomp in (summary.murphy, summary.murphy_unrounded):
                res_direct = abs(decomp.brier_score - (decomp.uncertainty + decomp.reliability - decomp.resolution))
                assert math.isfinite(res_direct) and res_direct <= 1e-12
                assert decomp.identity_residual <= 1e-12

            # Direct cross-check against validation_harness.murphy_brier_decomposition
            direct_bin = murphy_brier_decomposition(cell.y_true, p_vec, round_decimals=2)
            assert abs(direct_bin.brier_score - summary.murphy.brier_score) <= 1e-15
            assert direct_bin.identity_residual <= 1e-12
            if h == 5 and uni == "US_FULL_EX_SPY":
                direct_raw = murphy_brier_decomposition(cell.y_true[:1000], p_vec[:1000], round_decimals=None)
                assert direct_raw.identity_residual <= 1e-12
            assert abs(float(np.mean((p_vec - cell.y_true) ** 2)) - summary.brier_score) <= 1e-15

        # CONST_050 exact Brier = 0.25 and BSS = 0.0
        assert cell.model_summaries["CONST_050"].brier_score == pytest.approx(0.25, abs=1e-15)
        assert cell.model_summaries["CONST_050"].bss_vs_const050 == pytest.approx(0.0, abs=1e-15)

        # Selective abstention monotonicity & exact transaction cost deduction
        cost = cell.round_trip_cost_bps
        for m_id in V2_CANDIDATE_MODEL_IDS:
            abst = cell.model_summaries[m_id].abstention_by_tau
            assert tuple(sorted(abst.keys())) == V2_ABSTENTION_TAUS
            assert abst[0.00].coverage == pytest.approx(1.0, abs=1e-15)
            assert abst[0.00].coverage >= abst[0.03].coverage >= abst[0.05].coverage >= 0.0
            for tau in V2_ABSTENTION_TAUS:
                am = abst[tau]
                assert am.abstention_rate == pytest.approx(1.0 - am.coverage, abs=1e-15)
                if am.n_selected > 0 and am.n_active_trades == am.n_selected:
                    assert am.conditional_net_excess_bps == pytest.approx(
                        am.conditional_gross_excess_bps - cost, rel=1e-12, abs=1e-9
                    )
                    assert am.portfolio_net_excess_bps == pytest.approx(
                        am.coverage * am.conditional_net_excess_bps, rel=1e-12, abs=1e-9
                    )

        c050_a0 = cell.model_summaries["CONST_050"].abstention_by_tau[0.00]
        assert c050_a0.n_active_trades == 0
        assert c050_a0.portfolio_net_excess_bps == 0.0


def test_calibrator_synthetic_shrinkage_pava_ties_and_no_test_leakage() -> None:
    """Verify overconfident noisy logits drive T > 1.0, PAVA handles ties monotonically,
    constant-class y_train is handled cleanly, and circular-shift stat_fn works with plus-one floor."""
    rng = np.random.default_rng(np.random.PCG64(31415))

    # Overconfident logits (scale 3.5) against pure 50/50 noise -> TempShrink must find T >> 1.0
    noisy_logits = rng.normal(0.0, 3.5, size=250)
    noisy_y = (rng.random(size=250) < 0.50).astype(np.float64)
    tc = fit_temperature_shrink_calibrator(noisy_logits, noisy_y, temp_bounds=(1.0, 100.0))
    assert tc.temperature > 5.0
    p_shrunk = tc.predict_proba(noisy_logits)
    assert np.all(np.abs(p_shrunk - 0.50) < np.abs(expit(noisy_logits) - 0.50))

    # Underconfident informative logits -> TempShrink clamps at lower bound T == 1.0
    sig_logits = np.linspace(-1.0, 1.0, 200)
    sig_y = (sig_logits > 0.0).astype(np.float64)
    tc_lo = fit_temperature_shrink_calibrator(sig_logits, sig_y, temp_bounds=(1.0, 100.0))
    assert tc_lo.temperature == pytest.approx(1.0, abs=1e-12)

    # PAVA tie-handling & order invariance + strict [0.01, 0.99] clip
    tied_x = np.array([0.0, -2.0, 0.0, 2.0, 2.0, -2.0, 0.5, 0.5])
    tied_y = np.array([1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0])
    iso_1 = fit_isotonic_pava_calibrator(tied_x, tied_y, clip_bounds=(0.01, 0.99))
    perm = np.array([5, 3, 0, 7, 2, 1, 6, 4])
    iso_2 = fit_isotonic_pava_calibrator(tied_x[perm], tied_y[perm], clip_bounds=(0.01, 0.99))
    grid = np.linspace(-5.0, 5.0, 101)
    p1 = iso_1.predict_proba(grid)
    p2 = iso_2.predict_proba(grid)
    assert np.array_equal(p1, p2)
    assert float(np.min(p1)) >= 0.01 and float(np.max(p1)) <= 0.99
    assert np.all(np.diff(p1) >= -1e-15)

    # Platt calibrator finite & order-invariant
    pl_1 = fit_platt_calibrator(noisy_logits, noisy_y, l2_lambda=1e-4)
    pl_2 = fit_platt_calibrator(noisy_logits[::-1], noisy_y[::-1], l2_lambda=1e-4)
    assert pl_1.slope_a == pytest.approx(pl_2.slope_a, rel=1e-10, abs=1e-10)
    assert pl_1.intercept_b == pytest.approx(pl_2.intercept_b, rel=1e-10, abs=1e-10)
    pp = pl_1.predict_proba(grid)
    assert np.all(np.isfinite(pp)) and float(np.min(pp)) >= 0.0 and float(np.max(pp)) <= 1.0

    # Constant-class y_train produces finite zero-weight L2 logistic model
    x_const = rng.normal(size=(30, 5))
    m_ones = fit_l2_logistic_regression(x_const, np.ones(30), l2_lambda=1.0)
    assert m_ones.converged is True
    assert m_ones.weights == (0.0, 0.0, 0.0, 0.0, 0.0)
    assert np.all(np.isfinite(m_ones.predict_proba(x_const)))

    # Strict train/cal separation: modifying cal does not affect train ortho/logit
    x_tr = rng.normal(size=(80, 5))
    y_tr = (rng.random(80) < 0.5).astype(np.float64)
    x_ca = rng.normal(size=(40, 5))
    y_ca_a = (rng.random(40) < 0.5).astype(np.float64)
    y_ca_b = 1.0 - y_ca_a

    ortho_fit = fit_orthogonalizer_on_train(x_tr)
    logit_fit = fit_l2_logistic_regression(ortho_fit.transform(x_tr), y_tr, l2_lambda=1.0)
    z_ca = logit_fit.predict_logit(ortho_fit.transform(x_ca))
    pl_a = fit_platt_calibrator(z_ca, y_ca_a)
    pl_b = fit_platt_calibrator(z_ca, y_ca_b)
    assert pl_a.intercept_b != pl_b.intercept_b

    # Direct selective abstention empty-selection check (tau > max |p - 0.50|) -> NaN (no fallback)
    abst_empty = compute_v2_abstention_metrics(
        np.array([0.0, 1.0, 1.0, 0.0]),
        np.array([0.50, 0.51, 0.49, 0.50]),
        np.array([10.0, 20.0, -15.0, 5.0]),
        cost_bps=10.0,
        taus=(0.00, 0.10),
    )
    assert abst_empty[0.10].n_selected == 0
    assert math.isnan(abst_empty[0.10].brier_selected)
    assert math.isnan(abst_empty[0.10].bss_selective_vs_const050)
    assert abst_empty[0.10].portfolio_net_excess_bps == 0.0

    # Circular-shift helper plus-one p-value floor check with missing entries (NaN outcomes masked)
    t_len, n_sym = 60, 4
    mask = np.ones((t_len, n_sym), dtype=bool)
    mask[:10, 3] = False
    y_2d = np.where(mask, (rng.random((t_len, n_sym)) < 0.5).astype(np.float64), np.nan)
    p_2d = np.where(mask, np.clip(0.5 + rng.normal(0.0, 0.08, (t_len, n_sym)), 0.05, 0.95), 0.50)
    stat_fn = make_circular_shift_brier_stat_fn(mask)
    cs = synchronized_circular_shift_null(p_2d, y_2d, stat_fn, n_shifts=99, min_shift=5, seed=42, alternative="greater")
    assert math.isfinite(cs.p_value)
    assert 1.0 / 100.0 - 1e-12 <= cs.p_value <= 1.0


# ---------------------------------------------------------------------------
# 5. Deterministic Reproducibility & On-Disk Real Report Integrity
# ---------------------------------------------------------------------------


def test_deterministic_reproducibility_on_real_subset(tmp_path: Path) -> None:
    """Two runs of run_v2_exploratory on an identical real multi-universe subset must emit
    identical report_sha256, byte-identical strict JSON, and identical Markdown output."""
    subset = ("QQQ", "NVDA", "GGAL", "MELI", "SIVB")
    dir_1 = tmp_path / "run_1"
    dir_2 = tmp_path / "run_2"
    n_boot = 40
    n_shifts = 40

    rep_1 = run_v2_exploratory(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_1,
        registry_path=":memory:",
        symbols_filter=subset,
        verify_snapshot_sha=False,
        n_boot=n_boot,
        n_shifts=n_shifts,
    )
    rep_2 = run_v2_exploratory(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_2,
        registry_path=":memory:",
        symbols_filter=subset,
        verify_snapshot_sha=False,
        n_boot=n_boot,
        n_shifts=n_shifts,
    )

    assert rep_1["report_sha256"] == rep_2["report_sha256"]
    assert len(rep_1["report_sha256"]) == 64
    assert rep_1["phase"] == "EXPLORATORY"
    assert rep_1["owner_engine"] == "DR-3"
    assert rep_1["implement_authorized"] is False
    assert rep_1["is_holdout_consumed"] is False
    assert rep_1["used_sealed_holdout"] is False
    assert rep_1["pit_valid"] is True
    assert rep_1["dag_valid"] is True
    assert rep_1["causal_truncation_audit"]["all_passed"] is True
    assert float(rep_1["causal_truncation_audit"]["max_abs_diff"]) == 0.0
    assert int(rep_1["n_evaluated_cells"]) == 16
    assert int(rep_1["n_unavailable_cells"]) == 8

    json_p1 = dir_1 / "dr3_v2_exploratory_report.json"
    json_p2 = dir_2 / "dr3_v2_exploratory_report.json"
    md_p1 = dir_1 / "dr3_v2_exploratory_report.md"
    md_p2 = dir_2 / "dr3_v2_exploratory_report.md"
    assert json_p1.is_file() and json_p2.is_file()
    assert md_p1.is_file() and md_p2.is_file()

    bytes_1 = json_p1.read_bytes()
    bytes_2 = json_p2.read_bytes()
    assert bytes_1 == bytes_2, "JSON outputs differ across identical deterministic runs"
    assert md_p1.read_text(encoding="utf-8") == md_p2.read_text(encoding="utf-8")

    text_1 = bytes_1.decode("utf-8")
    parsed_1 = json.loads(text_1, parse_constant=_strict_no_nan_constant)
    dumped_1 = json.dumps(parsed_1, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped_1 and "Infinity" not in dumped_1

    verify_copy = dict(parsed_1)
    declared_sha = verify_copy.pop("report_sha256")
    assert compute_report_sha256(verify_copy) == declared_sha

    _assert_no_local_paths_or_secrets(text_1, "subset dr3_v2_exploratory_report.json")
    _assert_no_local_paths_or_secrets(md_p1.read_text(encoding="utf-8"), "subset dr3_v2_exploratory_report.md")

    # Resampling p-value floor 1/(B+1) on subset run
    floor_sub = 1.0 / float(n_boot + 1)
    sub_pvals = _collect_recursive_pvalues(parsed_1)
    assert len(sub_pvals) >= 64 * 3
    for p_path, p_val in sub_pvals:
        assert math.isfinite(p_val) and floor_sub - 1e-12 <= p_val <= 1.0, f"{p_path}={p_val}"


def test_on_disk_v2_exploratory_report_integrity_multiplicity_and_power() -> None:
    """Comprehensive audit of on-disk research/directional_swing/reports/dr3_v2_exploratory_report.{json,md}:
    strict JSON, self-hash, exploratory governance, zero local paths/secrets, 0 holdout bars,
    10+ symbol causal truncation, all 16 full-universe cells + BYMA_LITE DATA_UNAVAILABLE,
    64-hypothesis RW & SPA, MCS 95% over 7 models, MDE/power at M in {1,2,4,8} for T_oos and T=126,
    exact Murphy identities <= 1e-12, and universal p_value >= 1/(2000+1)."""
    assert REPORT_JSON_PATH.is_file(), f"Missing real report JSON at {REPORT_JSON_PATH}"
    assert REPORT_MD_PATH.is_file(), f"Missing real report Markdown at {REPORT_MD_PATH}"

    prereg = load_dr3_v2_exploratory_manifest(MANIFEST_PATH, require_seals=True)
    raw_json_text = REPORT_JSON_PATH.read_text(encoding="utf-8")
    raw_md_text = REPORT_MD_PATH.read_text(encoding="utf-8")

    # 1. Strict JSON (reject NaN/Infinity) & zero absolute local paths or secrets
    report = json.loads(raw_json_text, parse_constant=_strict_no_nan_constant)
    dumped = json.dumps(report, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped and "Infinity" not in dumped
    _assert_no_local_paths_or_secrets(raw_json_text, "on-disk dr3_v2_exploratory_report.json")
    _assert_no_local_paths_or_secrets(raw_md_text, "on-disk dr3_v2_exploratory_report.md")

    # 2. Recomputed report_sha256 matches declared & cryptographic seals appear in Markdown
    verify_copy = dict(report)
    declared_sha = verify_copy.pop("report_sha256")
    assert isinstance(declared_sha, str) and len(declared_sha) == 64
    assert compute_report_sha256(verify_copy) == declared_sha
    assert declared_sha in raw_md_text
    assert prereg.manifest_sha256 in raw_md_text
    assert prereg.envelope_sha256 in raw_md_text
    assert prereg.data_snapshot_version in raw_md_text
    assert prereg.code_git_commit_sha in raw_md_text

    # 3. Exploratory governance invariants (never authorized, holdout never consumed)
    assert report["owner_engine"] == "DR-3"
    assert report["experiment_id"] == "dr3_v2_market_neutral_exploratory"
    assert report["phase"] == "EXPLORATORY"
    assert report["implement_authorized"] is False
    assert report["is_holdout_consumed"] is False
    assert report["used_sealed_holdout"] is False
    assert report["pit_valid"] is True
    assert report["dag_valid"] is True
    assert report["manifest_sha256"] == prereg.manifest_sha256
    assert report["envelope_sha256"] == prereg.envelope_sha256
    assert report["data_snapshot_version"] == prereg.data_snapshot_version
    assert report["code_git_commit_sha"] == prereg.code_git_commit_sha
    assert float(report["minimum_relevant_effect"]) == 0.005
    assert float(report["minimum_relevant_effect_brier"]) == pytest.approx(0.00125, abs=1e-15)
    assert report["governance"] == dict(V2_GOVERNANCE_META)
    assert report["governance_decision"]["implement_authorized"] is False
    assert report["governance_decision"]["decision"] == "BLOCKED_EXPLORATORY"

    # 4. Zero sealed-holdout bars (OHLCV, SPY, splits, ORATS IV30)
    hb = report["holdout_barrier_audit"]
    assert hb["phase"] == "EXPLORATORY"
    assert hb["holdout_authorized"] is False
    assert hb["used_sealed_holdout"] is False
    assert hb["is_holdout_consumed"] is False
    assert hb["zero_holdout_rows_verified"] is True
    assert hb["spy_excluded_from_targets"] is True
    assert hb["max_date_strictly_before_holdout"] is True
    assert str(hb["max_ohlcv_trade_date"]) <= "2026-05-27"
    assert str(hb["max_spy_trade_date"]) <= "2026-05-27"
    assert int(hb["ohlcv_holdout_bars_loaded"]) == 0
    assert int(hb["spy_holdout_bars_loaded"]) == 0
    assert int(hb["splits_holdout_events_loaded"]) == 0
    assert int(hb["orats_iv30_rows_loaded"]) == 0
    assert int(hb["orats_iv30_holdout_rows_loaded"]) == 0
    assert int(hb["ohlcv_holdout_rows_excluded_on_disk"]) > 0
    assert "data_root_resolved" not in report["dataset_audit"]

    # 5. Joint symbol + SPY causal truncation audit on >= 10 required symbols
    trunc = report["causal_truncation_audit"]
    assert trunc["all_passed"] is True
    assert float(trunc["tol"]) == 0.0
    assert float(trunc["max_abs_diff"]) == 0.0
    assert trunc["joint_symbol_and_spy_future_perturbed"] is True
    checked = set(trunc["symbols_checked"])
    assert int(trunc["n_symbols_checked"]) == len(checked) >= 10
    assert set(V2_TRUNCATION_REQUIRED_SYMBOLS).issubset(checked)
    assert {"SIVB", "TWTR", "ATVI"}.issubset(set(trunc["delisted_symbols_checked"]))

    # 6. All 16 full-universe evaluated cells + BYMA_LITE DATA_UNAVAILABLE
    min_p_floor = 1.0 / float(2000 + 1)
    assert int(report["n_evaluated_cells"]) == 16
    assert int(report["n_unavailable_cells"]) == 8
    assert report["unavailable_universes"]["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"
    assert int(report["unavailable_universes"]["BYMA_LITE"]["n_symbols"]) == 0

    cells = report["cells"]
    assert len(cells) == 24
    eval_cells = [c for c in cells if c["status"] == "EVALUATED"]
    unavail_cells = [c for c in cells if c["status"] == "DATA_UNAVAILABLE"]
    assert len(eval_cells) == 16
    assert len(unavail_cells) == 8

    expected_eval_tuples = {
        (est, uni, h)
        for est in V2_ESTIMANDS
        for uni in V2_UNIVERSES_EVALUATED
        for h in V2_HORIZONS
    }
    observed_eval_tuples = {(c["estimand"], c["universe"], int(c["horizon_bars"])) for c in eval_cells}
    assert observed_eval_tuples == expected_eval_tuples

    for uc in unavail_cells:
        assert uc["universe"] == "BYMA_LITE"
        assert uc["implement_authorized"] is False
        assert int(uc["n_symbols"]) == 0
        assert int(uc["n_folds"]) == 0

    for cell in eval_cells:
        uni = cell["universe"]
        h = int(cell["horizon_bars"])
        assert cell["implement_authorized"] is False
        assert int(cell["n_symbols"]) == (43 if uni == "US_FULL_EX_SPY" else 12)
        assert "SPY" not in cell["symbols"]
        assert float(cell["round_trip_cost_bps"]) == V2_ROUND_TRIP_COST_BPS[uni]
        assert int(cell["n_folds"]) == 4
        assert int(cell["embargo_bars"]) >= 15 and int(cell["embargo_bars"]) >= h
        assert cell["zero_label_overlap"] is True
        assert int(cell["n_oos_dates"]) == 504

        for fd in cell["folds"]:
            assert fd["zero_label_overlap"] is True
            assert int(fd["effective_embargo_periods"]) >= 15
            assert str(fd["max_train_resolve_date"]) < str(fd["min_cal_signal_date"])
            assert str(fd["max_cal_resolve_date"]) < str(fd["min_test_signal_date"])
            for wk in ("train_window", "cal_window", "test_window"):
                assert str(fd[wk][0]) < SEALED_HOLDOUT_START
                assert str(fd[wk][1]) < SEALED_HOLDOUT_START
            ortho_d = fd["orthogonalizer"]
            assert float(ortho_d["max_cross_block_abs_corr_train"]) <= 1e-10
            assert float(ortho_d["effective_rank_gain_pearson"]) > 0.0
            cals_d = fd["calibrators"]
            assert 1.0 <= float(cals_d["temp_shrink_T"]) <= 100.0
            assert 0.01 - 1e-15 <= float(cals_d["isotonic_min_prob"]) <= float(cals_d["isotonic_max_prob"]) <= 0.99 + 1e-15

        # All 7 models: exact Murphy identity <= 1e-12, abstention taus, circular shift floor
        mm = cell["model_metrics"]
        assert set(mm.keys()) == set(V2_ALL_MODEL_IDS)
        for m_id in V2_ALL_MODEL_IDS:
            entry = mm[m_id]
            for mk in ("murphy_decomposition", "murphy_unrounded", "murphy_binned_3dp"):
                md = entry[mk]
                bs = float(md["brier_score"])
                unc = float(md["uncertainty"])
                rel = float(md["reliability"])
                res = float(md["resolution"])
                assert abs(bs - (unc + rel - res)) <= 1e-12
                assert float(md["identity_residual"]) <= 1e-12
            assert set(entry["abstention_by_tau"].keys()) == {"0.00", "0.03", "0.05"}
            if m_id in EXPECTED_CANDIDATES:
                cs = entry["circular_shift_null"]
                assert int(cs["n_shifts"]) == 2000
                assert min_p_floor - 1e-12 <= float(cs["p_value"]) <= 1.0
            else:
                cs = entry.get("circular_shift_null")
                if cs is not None and cs.get("p_value") is not None:
                    assert int(cs["n_shifts"]) == 2000
                    assert min_p_floor - 1e-12 <= float(cs["p_value"]) <= 1.0

        # MCS 95% over all 7 models
        mcs = cell["mcs_95_brier"]
        assert float(mcs["alpha"]) == 0.05
        assert int(mcs["n_boot"]) == 2000
        assert int(mcs["n_models"]) == 7
        assert set(mcs["p_values"].keys()) == set(V2_ALL_MODEL_IDS)
        assert len(mcs["included_names"]) >= 1
        for p_mcs in mcs["p_values"].values():
            assert min_p_floor - 1e-12 <= float(p_mcs) <= 1.0

        # Pairwise vs all 3 baselines for all 4 candidates
        pw_map = cell["pairwise_vs_baselines"]
        assert set(pw_map.keys()) == set(EXPECTED_CANDIDATES)
        for cand_id in EXPECTED_CANDIDATES:
            assert set(pw_map[cand_id].keys()) == set(EXPECTED_BASELINES)
            for base_id in EXPECTED_BASELINES:
                pw = pw_map[cand_id][base_id]
                for p_val in (
                    float(pw["stationary_bootstrap"]["p_value_greater"]),
                    float(pw["circular_shift_null"]["p_value"]),
                    float(pw["p_rw_64"]),
                    float(pw["p_rw_64_raw"]),
                    float(pw["p_rw_32_estimand"]),
                    float(pw["spa_cell_brier"]["p_lower"]),
                    float(pw["spa_cell_brier"]["p_consistent"]),
                    float(pw["spa_cell_brier"]["p_upper"]),
                ):
                    assert min_p_floor - 1e-12 <= p_val <= 1.0

    # 7. 64-hypothesis Romano-Wolf & Hansen SPA multiplicity control
    jm = report["joint_multiplicity_64"]
    assert int(jm["n_hypotheses"]) == 64
    assert int(jm["n_cells_evaluated"]) == 16
    assert int(jm["n_candidates"]) == 4
    assert int(jm["n_baselines"]) == 3
    assert int(jm["n_boot"]) == 2000
    assert int(jm["horizon_floor"]) == 15
    assert int(jm["n_common_oos_dates"]) == 504
    assert len(jm["hypothesis_names"]) == 64

    for ref_id in EXPECTED_BASELINES:
        rw = jm["romano_wolf_64_brier_by_reference"][ref_id]
        raw_p = rw["raw_p_values"]
        adj_p = rw["adjusted_p_values"]
        assert len(raw_p) == 64 and len(adj_p) == 64
        for hk, pr_v in raw_p.items():
            pr = float(pr_v)
            pa = float(adj_p[hk])
            assert min_p_floor - 1e-12 <= pr <= 1.0
            assert min_p_floor - 1e-12 <= pa <= 1.0
            assert pa + 1e-12 >= pr

        spa = jm["spa_64_brier_by_reference"][ref_id]
        pl_v, pc_v, pu_v = float(spa["p_lower"]), float(spa["p_consistent"]), float(spa["p_upper"])
        assert min_p_floor - 1e-12 <= pl_v <= pc_v + 1e-12 <= pu_v + 1e-12 <= 1.0 + 1e-12

    assert set(jm["within_estimand_32_by_estimand"].keys()) == set(V2_ESTIMANDS)
    for h in V2_HORIZONS:
        pmcs = jm["mcs_95_by_horizon_pooled"][f"H{h}"]
        assert set(pmcs["p_values"].keys()) == set(V2_ALL_MODEL_IDS)
        assert len(pmcs["included_names"]) >= 1
        for pv in pmcs["p_values"].values():
            assert min_p_floor - 1e-12 <= float(pv) <= 1.0

    # 8. Prospective MDE & Power for M in {1, 2, 4, 8} at T_oos (504) and T=126
    pm = report["power_mde_feasibility"]
    assert pm["is_prospective_only"] is True
    assert pm["observed_effect_passed"] is False
    assert list(pm["family_sizes_evaluated"]) == [1, 2, 4, 8]
    assert int(pm["sealed_holdout_sessions"]) == 126
    assert float(pm["mre_bss"]) == 0.005
    assert float(pm["mre_brier"]) == pytest.approx(0.00125, abs=1e-15)
    assert set(float(x) for x in pm["target_power_levels"]) == {0.6, 0.8}
    assert len(pm["by_cell"]) == 16

    for ck, c_entry in pm["by_cell"].items():
        t_oos_cell = int(c_entry["n_oos_dates"])
        assert t_oos_cell == 504
        for ref_id in EXPECTED_BASELINES:
            r_entry = c_entry["by_reference"][ref_id]
            wf_map = r_entry["walkforward_scale"]
            ho_map = r_entry["sealed_holdout_scale"]
            assert set(wf_map.keys()) == {"M1", "M2", "M4", "M8"}
            assert set(ho_map.keys()) == {"M1", "M2", "M4", "M8"}
            assert set(r_entry["walkforward_scale_ex_ante_train0"].keys()) == {"M1", "M2", "M4", "M8"}
            assert set(r_entry["sealed_holdout_scale_ex_ante_train0"].keys()) == {"M1", "M2", "M4", "M8"}

            prev_mde_wf = -1.0
            prev_mde_ho = -1.0
            for m_sz in (1, 2, 4, 8):
                mk = f"M{m_sz}"
                wf_m = wf_map[mk]
                ho_m = ho_map[mk]
                assert int(wf_m["n_obs"]) == t_oos_cell
                assert int(ho_m["n_obs"]) == 126
                assert int(wf_m["family_size_m"]) == m_sz
                assert int(ho_m["family_size_m"]) == m_sz
                assert wf_m["is_prospective_only"] is True
                assert ho_m["is_prospective_only"] is True
                assert float(wf_m["effective_n_multiplier"]) >= 1.0 - 1e-12
                assert float(ho_m["effective_n_multiplier"]) >= 1.0 - 1e-12
                assert 0.0 <= float(wf_m["power_at_mre"]) <= 1.0
                assert 0.0 <= float(ho_m["power_at_mre"]) <= 1.0
                if not bool(wf_m.get("degenerate_zero_sigma_guard", False)):
                    mde_wf_80 = float(wf_m["mde_bss_power_080"])
                    mde_wf_60 = float(wf_m["mde_bss_power_060"])
                    mde_ho_80 = float(ho_m["mde_bss_power_080"])
                    mde_ho_60 = float(ho_m["mde_bss_power_060"])
                    assert 0.0 < mde_wf_60 <= mde_wf_80
                    assert 0.0 < mde_ho_60 <= mde_ho_80
                    assert mde_wf_80 >= prev_mde_wf - 1e-12, f"{ck} {ref_id} non-monotonic WF MDE at {mk}"
                    assert mde_ho_80 >= prev_mde_ho - 1e-12, f"{ck} {ref_id} non-monotonic HO MDE at {mk}"
                    assert mde_ho_80 > mde_wf_80, f"{ck} {ref_id} {mk}: holdout T=126 MDE must exceed T=504 MDE"
                    prev_mde_wf = mde_wf_80
                    prev_mde_ho = mde_ho_80

    # 9. Recursive catch-all: EVERY bootstrap/circular-shift/multiplicity p-value >= 1/(2000+1)
    all_pvals = _collect_recursive_pvalues(report)
    assert len(all_pvals) >= 64 * 6
    for p_path, p_val in all_pvals:
        assert math.isfinite(p_val), f"Non-finite p-value at {p_path}: {p_val}"
        assert p_val > 0.0, f"Exact zero p-value forbidden at {p_path}: {p_val}"
        assert min_p_floor - 1e-12 <= p_val <= 1.0, (
            f"p-value below 1/(2000+1) at {p_path}: {p_val} (floor={min_p_floor})"
        )
