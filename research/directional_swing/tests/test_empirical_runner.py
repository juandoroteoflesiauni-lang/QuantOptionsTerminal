"""F3-3 Tests for Pre-Registered Real-Data PIT Loader & Empirical Confirmatory Runner."""

from __future__ import annotations

import json
import math
from pathlib import Path
import re
from typing import Any

import polars as pl
import pytest

from validation_harness import (
    REQUIRED_MANIFEST_FIELDS,
    ExperimentManifest,
    HoldoutBarrierBreachError,
    ManifestValidationError,
    SealedHoldoutAlreadyConsumedError,
    compute_report_sha256,
)

from directional_swing.dataset_loader import (
    align_benchmark_causally,
    assert_bars_respect_holdout_barrier,
    default_oracle_data_root,
    load_pit_empirical_dataset,
)
from directional_swing.run_empirical_validation import (
    load_dr3_empirical_manifest,
    run_empirical_validation,
)

SWING_ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = SWING_ROOT / "manifests" / "dr3_empirical_v1_manifest.json"
REPORT_JSON_PATH = SWING_ROOT / "reports" / "dr3_empirical_v1_report.json"
REPORT_MD_PATH = SWING_ROOT / "reports" / "dr3_empirical_v1_report.md"


def _strict_no_nan_constant(token: str) -> Any:
    raise AssertionError(f"Non-finite token found in JSON artifact: {token!r}")


def test_preregistered_manifest_schema_owner_phase_and_tamper_detection(tmp_path: Path) -> None:
    """Verify dr3_empirical_v1_manifest.json satisfies all 20 DR-7 fields, owner_engine=='DR-3', and SHA seals."""
    assert MANIFEST_PATH.is_file(), f"Missing frozen manifest at {MANIFEST_PATH}"

    prereg = load_dr3_empirical_manifest(MANIFEST_PATH)
    assert prereg.owner_engine == "DR-3"
    assert prereg.manifest.phase == "CONFIRMATORY"
    assert prereg.manifest.experiment_id == "dr3_empirical_v1_confirmatory"
    assert prereg.horizons == (2, 5, 10, 15)
    assert prereg.universe_partitions == ("US_FULL", "ADR_DUAL", "BYMA_LITE")
    assert prereg.nominal_alpha == 0.05
    assert prereg.target_power == 0.80
    assert prereg.manifest.random_seed == 42
    assert int(prereg.hyperparameter_space_spec["search_budget_trials"]) == 1

    # Confirm all 20 mandatory fields of ExperimentManifest are present
    canonical_dict = prereg.manifest.to_canonical_dict()
    assert set(canonical_dict.keys()) == set(REQUIRED_MANIFEST_FIELDS)
    assert len(canonical_dict) == 20

    # Tampering any field must trigger deterministic ManifestValidationError
    raw_json = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    tampered = dict(raw_json)
    tampered["nominal_alpha"] = 0.25
    tampered_path = tmp_path / "tampered_manifest.json"
    tampered_path.write_text(json.dumps(tampered, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        load_dr3_empirical_manifest(tampered_path)

    # Wrong owner_engine must fail even if envelope_sha256 is recomputed
    wrong_owner = dict(raw_json)
    wrong_owner.pop("envelope_sha256", None)
    wrong_owner["owner_engine"] = "DR-1"
    wrong_owner["envelope_sha256"] = compute_report_sha256(wrong_owner)
    wrong_owner_path = tmp_path / "wrong_owner_manifest.json"
    wrong_owner_path.write_text(json.dumps(wrong_owner, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="owner_engine"):
        load_dr3_empirical_manifest(wrong_owner_path)


def test_enforce_holdout_barrier_excludes_all_holdout_bars_and_blocks_breaches() -> None:
    """Verify zero sealed-holdout bars enter CONFIRMATORY and direct breach raises HoldoutBarrierBreachError."""
    prereg = load_dr3_empirical_manifest(MANIFEST_PATH)
    holdout_start = prereg.manifest.sealed_holdout[0]
    assert holdout_start == "2026-05-28"

    dataset = load_pit_empirical_dataset(
        data_root=default_oracle_data_root(),
        phase="CONFIRMATORY",
        sealed_holdout_start=holdout_start,
        allow_holdout=False,
    )
    summary = dataset.audit_summary
    assert summary.data_snapshot_sha256 == prereg.data_snapshot_version
    assert summary.selection_mode == "RETROSPECTIVE_QUOTA"
    assert summary.symbols_loaded == 56
    assert summary.delisted_count == 11
    assert summary.holdout_rows_excluded == 5670
    assert summary.date_min == "2021-01-15"
    assert summary.date_max is not None and summary.date_max < holdout_start
    assert summary.date_max == "2026-05-27"
    assert summary.universes_available == ("US_FULL", "ADR_DUAL")
    assert summary.universes_unavailable == ("BYMA_LITE",)
    assert summary.rows_admitted + summary.rows_quarantined + summary.holdout_rows_excluded == summary.rows_total

    for uni_assets in dataset.assets_by_universe.values():
        for asset in uni_assets:
            for bar in asset.bars:
                assert str(bar["trade_date"]) < holdout_start
                assert bar["bar_closed"] is True
                assert int(bar["effective_avail_utc"]) <= int(bar["emit_utc"])

    # Causal benchmark alignment without back-fill when SPY starts later than asset
    sample_bars = [
        {"timestamp_utc_sec": 1_700_000_000, "trade_date": "2023-11-14"},
        {"timestamp_utc_sec": 1_700_086_400, "trade_date": "2023-11-15"},
    ]
    aligned = align_benchmark_causally(sample_bars, [1_700_086_400], [450.25])
    assert aligned[0]["benchmarkClose"] is None
    assert aligned[1]["benchmarkClose"] == 450.25

    # Direct breach into holdout under CONFIRMATORY must raise HoldoutBarrierBreachError
    with pytest.raises(HoldoutBarrierBreachError):
        assert_bars_respect_holdout_barrier(
            ["2026-05-26", "2026-05-27", "2026-05-28"],
            phase="CONFIRMATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=False,
        )

    with pytest.raises(HoldoutBarrierBreachError):
        load_pit_empirical_dataset(
            data_root=default_oracle_data_root(),
            phase="CONFIRMATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=False,
            symbols_filter=("SPY",),
            fail_on_holdout_rows_in_file=True,
        )


def test_deterministic_reproducibility_and_strict_json_on_real_subset(tmp_path: Path) -> None:
    """Two runs on the identical real subset must emit byte-identical JSON and report_sha256."""
    subset = ("SPY", "AAPL", "NVDA", "MELI", "TWTR")
    dir_1 = tmp_path / "run_1"
    dir_2 = tmp_path / "run_2"

    rep_1 = run_empirical_validation(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_1,
        symbols_filter=subset,
        verify_snapshot_sha=False,
        n_boot_override=120,
    )
    rep_2 = run_empirical_validation(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_2,
        symbols_filter=subset,
        verify_snapshot_sha=False,
        n_boot_override=120,
    )

    assert rep_1["report_sha256"] == rep_2["report_sha256"]
    assert len(rep_1["report_sha256"]) == 64
    assert rep_1["causal_truncation_audit"]["all_passed"] is True
    assert rep_1["causal_truncation_audit"]["max_abs_diff"] == 0.0

    text_1 = (dir_1 / "dr3_empirical_v1_report.json").read_text(encoding="utf-8")
    text_2 = (dir_2 / "dr3_empirical_v1_report.json").read_text(encoding="utf-8")
    assert text_1 == text_2

    # Must round-trip cleanly with allow_nan=False
    parsed = json.loads(text_1, parse_constant=_strict_no_nan_constant)
    dumped = json.dumps(parsed, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped and "Infinity" not in dumped


def test_missing_universe_on_disk_reports_data_unavailable_without_fabrication(tmp_path: Path) -> None:
    """Missing disk data for ADR_DUAL and BYMA_LITE must yield DATA_UNAVAILABLE / INSUFFICIENT_EVIDENCE."""
    fake_root = tmp_path / "mini_oracle"
    (fake_root / "config").mkdir(parents=True)
    (fake_root / "data" / "canonical" / "rth_1D").mkdir(parents=True)
    (fake_root / "data" / "events" / "corporate_actions").mkdir(parents=True)

    # Copy ONLY pre-holdout (< 2026-05-28) SPY and AAPL rows; ADR_DUAL and BYMA_LITE have 0 files on disk
    real_root = default_oracle_data_root()
    for sym in ("SPY", "AAPL"):
        src_pq = real_root / "data" / "canonical" / "rth_1D" / f"{sym}.parquet"
        df = pl.read_parquet(src_pq).filter(pl.col("trade_date") < "2026-05-28")
        df.write_parquet(fake_root / "data" / "canonical" / "rth_1D" / f"{sym}.parquet")

    mini_uni = {
        "schema_version": 1,
        "selection_mode": "RETROSPECTIVE_QUOTA",
        "instruments": [
            {"ticker": "SPY", "asset_class": "US_ETF", "stratum": "US_ETF", "is_delisted": False},
            {"ticker": "AAPL", "asset_class": "US_EQUITY", "stratum": "MEGA_CAP", "is_delisted": False},
            {"ticker": "MELI", "asset_class": "US_ADR", "stratum": "US_ADR", "is_delisted": False},
        ],
    }
    (fake_root / "config" / "pilot_universe.json").write_text(
        json.dumps(mini_uni, indent=2), encoding="utf-8"
    )

    rep = run_empirical_validation(
        manifest_path=MANIFEST_PATH,
        report_dir=tmp_path / "out_missing",
        data_root=fake_root,
        verify_snapshot_sha=False,
        n_boot_override=80,
    )

    assert rep["dataset_audit"]["universes_available"] == ["US_FULL"]
    assert rep["dataset_audit"]["universes_unavailable"] == ["ADR_DUAL", "BYMA_LITE"]

    for cell in rep["cells"]:
        if cell["universe"] in ("ADR_DUAL", "BYMA_LITE"):
            assert cell["status"] == "DATA_UNAVAILABLE"
            assert cell["resolution"] == "INSUFFICIENT_EVIDENCE"
            assert cell["implement_authorized"] is False
            assert cell["n_symbols"] == 0


def test_experiment_registry_blocks_second_shot_on_sealed_holdout(tmp_path: Path) -> None:
    """Verify ExperimentRegistry locks holdout_key on first HOLD_OUT_EVALUATION and blocks any second shot
    without ever touching real >= 2026-05-28 sealed holdout bars."""
    fake_root = tmp_path / "sandbox_oracle"
    (fake_root / "config").mkdir(parents=True)
    (fake_root / "data" / "canonical" / "rth_1D").mkdir(parents=True)
    (fake_root / "data" / "events" / "corporate_actions").mkdir(parents=True)

    real_root = default_oracle_data_root()
    for sym in ("SPY", "AAPL"):
        src_pq = real_root / "data" / "canonical" / "rth_1D" / f"{sym}.parquet"
        # Strictly pre-2026-05-28 rows only; synthetic holdout window is 2025-01-02..2026-05-27
        df = pl.read_parquet(src_pq).filter(pl.col("trade_date") < "2026-05-28")
        df.write_parquet(fake_root / "data" / "canonical" / "rth_1D" / f"{sym}.parquet")

    mini_uni = {
        "schema_version": 1,
        "selection_mode": "RETROSPECTIVE_QUOTA",
        "instruments": [
            {"ticker": "SPY", "asset_class": "US_ETF", "stratum": "US_ETF", "is_delisted": False},
            {"ticker": "AAPL", "asset_class": "US_EQUITY", "stratum": "MEGA_CAP", "is_delisted": False},
        ],
    }
    (fake_root / "config" / "pilot_universe.json").write_text(
        json.dumps(mini_uni, indent=2), encoding="utf-8"
    )

    raw_env = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    raw_env.pop("envelope_sha256", None)
    raw_env.pop("manifest_sha256", None)
    raw_env["experiment_id"] = "dr3_empirical_v1_holdout_lock_test"
    raw_env["phase"] = "HOLD_OUT_EVALUATION"
    raw_env["train_window"] = ["2021-01-15", "2023-12-29"]
    raw_env["validation_window"] = ["2024-01-02", "2024-12-31"]
    raw_env["sealed_holdout"] = ["2025-01-02", "2026-05-27"]
    raw_env["date_range_train_val"] = ["2021-01-15", "2024-12-31"]
    raw_env["date_range_sealed_holdout"] = ["2025-01-02", "2026-05-27"]

    core_dict = {k: raw_env[k] for k in REQUIRED_MANIFEST_FIELDS}
    ho_manifest = ExperimentManifest.from_dict(core_dict)
    raw_env["manifest_sha256"] = ho_manifest.canonical_sha256()
    raw_env["envelope_sha256"] = compute_report_sha256(raw_env)

    ho_manifest_path = tmp_path / "holdout_manifest.json"
    ho_manifest_path.write_text(json.dumps(raw_env, indent=2, sort_keys=True, allow_nan=False), encoding="utf-8")

    reg_db = tmp_path / "holdout_lock.duckdb"
    first_rep = run_empirical_validation(
        manifest_path=ho_manifest_path,
        report_dir=tmp_path / "ho_run_1",
        data_root=fake_root,
        registry_path=reg_db,
        verify_snapshot_sha=False,
        allow_small_sample_test_splits=True,
        authorize_final_holdout=True,
        n_boot_override=50,
    )
    assert first_rep["used_sealed_holdout"] is True
    assert first_rep["is_holdout_consumed"] is True

    with pytest.raises(SealedHoldoutAlreadyConsumedError):
        run_empirical_validation(
            manifest_path=ho_manifest_path,
            report_dir=tmp_path / "ho_run_2",
            data_root=fake_root,
            registry_path=reg_db,
            verify_snapshot_sha=False,
            allow_small_sample_test_splits=True,
            authorize_final_holdout=True,
            n_boot_override=50,
        )


def test_real_empirical_report_on_disk_integrity_murphy_pvals_and_no_secrets() -> None:
    """Validate generated research/directional_swing/reports/dr3_empirical_v1_report.json on disk."""
    assert REPORT_JSON_PATH.is_file(), f"Expected real report JSON at {REPORT_JSON_PATH}"
    assert REPORT_MD_PATH.is_file(), f"Expected real report Markdown at {REPORT_MD_PATH}"

    raw_text = REPORT_JSON_PATH.read_text(encoding="utf-8")
    report = json.loads(raw_text, parse_constant=_strict_no_nan_constant)

    # Verify strict JSON round-trip and canonical report_sha256
    json.dumps(report, sort_keys=True, allow_nan=False)
    verify_copy = dict(report)
    declared_sha = verify_copy.pop("report_sha256")
    assert compute_report_sha256(verify_copy) == declared_sha

    # Zero secrets or local filesystem paths leaked
    secret_re = re.compile(r"(api[_-]?key|secret|password|bearer\s+[a-z0-9]|c:\\users|/home/)", re.IGNORECASE)
    assert secret_re.search(raw_text) is None

    assert report["owner_engine"] == "DR-3"
    assert report["phase"] == "CONFIRMATORY"
    assert report["used_sealed_holdout"] is False
    assert report["is_holdout_consumed"] is False
    assert report["pit_valid"] is True
    assert report["dag_valid"] is True
    assert report["causal_truncation_audit"]["all_passed"] is True
    assert report["causal_truncation_audit"]["max_abs_diff"] == 0.0

    n_boot = int(report["joint_multiplicity"]["n_boot"])
    assert n_boot == 2000
    min_p_bound = 1.0 / float(n_boot + 1) - 1e-12

    eval_cells = [c for c in report["cells"] if c["status"] == "EVALUATED"]
    unavail_cells = [c for c in report["cells"] if c["status"] == "DATA_UNAVAILABLE"]
    assert len(eval_cells) == 8  # US_FULL x 4 + ADR_DUAL x 4
    assert len(unavail_cells) == 4  # BYMA_LITE x 4

    for cell in eval_cells:
        assert cell["zero_label_overlap"] is True
        murphy_res = float(cell["proper_scoring"]["murphy_decomposition"]["identity_residual"])
        assert math.isfinite(murphy_res) and murphy_res <= 1e-12

        inf = cell["inference"]
        for p_val in (
            inf["p_romano_wolf_vs_zero"],
            inf["p_romano_wolf_vs_drift"],
            inf["spa_vs_zero"]["p_consistent"],
            inf["spa_vs_zero"]["p_lower"],
            inf["spa_vs_zero"]["p_upper"],
            inf["circular_shift_p_value"],
        ):
            assert float(p_val) >= min_p_bound
            assert float(p_val) <= 1.0

    assert report["governance"] == {
        "regimeTag": "EXPERIMENT_ONLY",
        "executionAuthorized": False,
        "validationStage": "UNVALIDATED_CORE",
    }
