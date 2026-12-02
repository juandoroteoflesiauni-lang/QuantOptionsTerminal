"""F3-5 Tests for Pre-Registered Real-Data PIT Loader, ORATS IV30 Alignment & Empirical Confirmatory Runner (DR-1)."""

from __future__ import annotations

import copy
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
    ExperimentRegistry,
    HoldoutBarrierBreachError,
    ManifestValidationError,
    SealedHoldoutAlreadyConsumedError,
    compute_report_sha256,
)

from volatility_vrp.dataset_loader import (
    DEFAULT_MAX_IV_STALENESS_SESSIONS,
    ORATS_IV30_TENOR_TRADING_DAYS,
    OratsIv30Observation,
    align_orats_iv30_causally,
    assert_bars_respect_holdout_barrier,
    default_oracle_data_root,
    load_dr1_empirical_manifest,
    load_pit_volatility_dataset,
    seal_dr1_manifest_envelope,
)
from volatility_vrp.engine import (
    MAX_VOLATILITY_UTC_SEC_EXCLUSIVE,
    VOLATILITY_CONTEXT_GOVERNANCE_META,
    VOLATILITY_EXPERIMENTAL_GOVERNANCE_META,
)
from volatility_vrp.run_empirical_validation import run_empirical_validation

VRP_ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = VRP_ROOT / "manifests" / "dr1_empirical_v1_manifest.json"
REPORT_JSON_PATH = VRP_ROOT / "reports" / "dr1_empirical_v1_report.json"
REPORT_MD_PATH = VRP_ROOT / "reports" / "dr1_empirical_v1_report.md"

SECRET_AND_LOCAL_PATH_RE = re.compile(
    r"(api[_-]?key|secret|password|bearer\s+[a-z0-9]|[a-z]:\\\\|[a-z]:/users|/home/|/users/)",
    re.IGNORECASE,
)


def _strict_no_nan_constant(token: str) -> Any:
    raise AssertionError(f"Non-finite token found in JSON artifact: {token!r}")


def _build_resigned_envelope(raw_json: dict[str, Any], *, resign_manifest: bool = False) -> dict[str, Any]:
    """Helper to rebuild DR-1 envelope seals cleanly in tests."""
    env = copy.deepcopy(raw_json)
    env.pop("envelope_sha256", None)
    if resign_manifest:
        env.pop("manifest_sha256", None)
        core = {k: env[k] for k in REQUIRED_MANIFEST_FIELDS}
        manifest = ExperimentManifest.from_dict(core)
        env["manifest_sha256"] = manifest.canonical_sha256()
    env["envelope_sha256"] = compute_report_sha256(env)
    return env


def test_preregistered_manifest_schema_owner_phase_and_tamper_detection(tmp_path: Path) -> None:
    """Verify dr1_empirical_v1_manifest.json satisfies 20 DR-7 fields, owner_engine=='DR-1', CONFIRMATORY, and dual SHA seals."""
    assert MANIFEST_PATH.is_file(), f"Missing frozen DR-1 manifest at {MANIFEST_PATH}"

    raw_text = MANIFEST_PATH.read_text(encoding="utf-8")
    raw_json = json.loads(raw_text, parse_constant=_strict_no_nan_constant)
    json.dumps(raw_json, sort_keys=True, allow_nan=False)

    prereg = load_dr1_empirical_manifest(MANIFEST_PATH, require_seals=True)
    assert prereg.owner_engine == "DR-1"
    assert prereg.manifest.phase == "CONFIRMATORY"
    assert prereg.manifest.experiment_id == "dr1_empirical_v1_confirmatory"
    assert prereg.manifest.horizon_bars == 5
    assert prereg.horizons == (2, 5, 10, 15)
    assert prereg.universe_partitions == ("US_FULL", "US_INDEX", "ADR_DUAL", "BYMA_LITE")
    assert prereg.minimum_relevant_effect == 0.02
    assert prereg.nominal_alpha == 0.05
    assert prereg.target_power == 0.80
    assert prereg.manifest.random_seed == 42
    assert prereg.manifest.sealed_holdout == ("2026-05-28", "2026-11-24")
    assert prereg.date_range_train_val == ("2021-01-15", "2026-05-27")
    assert prereg.date_range_sealed_holdout == ("2026-05-28", "2026-11-24")
    assert int(prereg.hyperparameter_space_spec["search_budget_trials"]) == 1
    assert prereg.survivorship_metadata["selection_mode"] == "RETROSPECTIVE_QUOTA"
    assert int(prereg.survivorship_metadata["total_symbols"]) == 56
    assert int(prereg.survivorship_metadata["delisted_count"]) == 11
    assert len(prereg.manifest_sha256) == 64
    assert len(prereg.envelope_sha256) == 64

    # Exact 20 mandatory fields of ExperimentManifest
    canonical_dict = prereg.manifest.to_canonical_dict()
    assert set(canonical_dict.keys()) == set(REQUIRED_MANIFEST_FIELDS)
    assert len(canonical_dict) == 20

    # Round-trip seal_dr1_manifest_envelope matches on-disk dual seals
    ext_fields = {
        k: v
        for k, v in raw_json.items()
        if k not in REQUIRED_MANIFEST_FIELDS and k not in ("manifest_sha256", "envelope_sha256")
    }
    resealed = seal_dr1_manifest_envelope(prereg.manifest, ext_fields)
    assert resealed["manifest_sha256"] == prereg.manifest_sha256
    assert resealed["envelope_sha256"] == prereg.envelope_sha256

    # 1. Tampering an extended field without updating envelope_sha256 must fail
    tampered_ext = copy.deepcopy(raw_json)
    tampered_ext["nominal_alpha"] = 0.25
    tampered_ext_path = tmp_path / "tampered_ext_manifest.json"
    tampered_ext_path.write_text(json.dumps(tampered_ext, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        load_dr1_empirical_manifest(tampered_ext_path)

    # 2. Tampering a core 20-field value AND re-computing envelope_sha256 (leaving manifest_sha256 stale) must fail
    tampered_core = copy.deepcopy(raw_json)
    tampered_core["random_seed"] = 999
    tampered_core_env = _build_resigned_envelope(tampered_core, resign_manifest=False)
    tampered_core_path = tmp_path / "tampered_core_manifest.json"
    tampered_core_path.write_text(
        json.dumps(tampered_core_env, sort_keys=True, allow_nan=False), encoding="utf-8"
    )
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        load_dr1_empirical_manifest(tampered_core_path)

    # 3. Missing envelope_sha256 under require_seals=True must fail
    no_env_sha = copy.deepcopy(raw_json)
    no_env_sha.pop("envelope_sha256")
    no_env_sha_path = tmp_path / "missing_env_sha.json"
    no_env_sha_path.write_text(json.dumps(no_env_sha, sort_keys=True, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="envelope_sha256"):
        load_dr1_empirical_manifest(no_env_sha_path, require_seals=True)

    # 4. Wrong owner_engine must fail even when envelope_sha256 is recomputed
    wrong_owner = copy.deepcopy(raw_json)
    wrong_owner["owner_engine"] = "DR-3"
    wrong_owner_env = _build_resigned_envelope(wrong_owner, resign_manifest=False)
    wrong_owner_path = tmp_path / "wrong_owner_manifest.json"
    wrong_owner_path.write_text(
        json.dumps(wrong_owner_env, sort_keys=True, allow_nan=False), encoding="utf-8"
    )
    with pytest.raises(ManifestValidationError, match="owner_engine"):
        load_dr1_empirical_manifest(wrong_owner_path)

    # 5. search_budget_trials != 1 under CONFIRMATORY must fail even when resealed
    bad_budget = copy.deepcopy(raw_json)
    bad_budget["hyperparameter_space_spec"]["search_budget_trials"] = 10
    bad_budget_env = _build_resigned_envelope(bad_budget, resign_manifest=False)
    bad_budget_path = tmp_path / "bad_budget_manifest.json"
    bad_budget_path.write_text(
        json.dumps(bad_budget_env, sort_keys=True, allow_nan=False), encoding="utf-8"
    )
    with pytest.raises(ManifestValidationError, match="search_budget_trials"):
        load_dr1_empirical_manifest(bad_budget_path)


def test_enforce_holdout_barrier_excludes_all_holdout_bars_and_blocks_breaches(tmp_path: Path) -> None:
    """Verify 0 holdout rows (2026-05-28..2026-11-24) enter CONFIRMATORY and breaches raise HoldoutBarrierBreachError."""
    prereg = load_dr1_empirical_manifest(MANIFEST_PATH)
    holdout_start = prereg.manifest.sealed_holdout[0]
    assert holdout_start == "2026-05-28"

    dataset = load_pit_volatility_dataset(
        data_root=default_oracle_data_root(),
        phase="CONFIRMATORY",
        sealed_holdout_start=holdout_start,
        allow_holdout=False,
    )
    summary = dataset.audit_summary
    assert summary.data_snapshot_sha256 == prereg.data_snapshot_version
    assert summary.inventoried_files_count == 169
    assert summary.selection_mode == "RETROSPECTIVE_QUOTA"
    assert summary.symbols_loaded == 56
    assert summary.delisted_count == 11
    assert summary.rows_total == 73_692
    assert summary.rows_admitted == 67_874
    assert summary.rows_quarantined == 148
    assert summary.holdout_rows_excluded == 5_670
    assert (
        summary.rows_admitted + summary.rows_quarantined + summary.holdout_rows_excluded
        == summary.rows_total
    )
    assert summary.splits_holdout_excluded_count == 1
    assert summary.orats_rows_total == 73_455
    assert summary.orats_holdout_rows_excluded == 5_667
    assert (
        summary.orats_rows_admitted + summary.orats_rows_quarantined + summary.orats_holdout_rows_excluded
        == summary.orats_rows_total
    )
    assert summary.orats_post_close_breaches == 0
    assert summary.date_min == "2021-01-15"
    assert summary.date_max == "2026-05-27"
    assert summary.date_max < holdout_start
    assert len(dataset.holdout_barrier_result.holdout_indices) == 0
    assert len(dataset.orats_holdout_barrier_result.holdout_indices) == 0

    # Verify universe partition sizes & non-fabrication
    assert summary.universes_available == ("US_FULL", "US_INDEX", "ADR_DUAL")
    assert summary.universes_unavailable == ("BYMA_LITE",)
    assert len(dataset.assets_by_universe["US_FULL"]) == 44
    assert len(dataset.assets_by_universe["US_INDEX"]) == 6
    assert len(dataset.assets_by_universe["ADR_DUAL"]) == 12
    assert len(dataset.assets_by_universe["BYMA_LITE"]) == 0
    us_full_syms = {a.symbol for a in dataset.assets_by_universe["US_FULL"]}
    us_idx_syms = {a.symbol for a in dataset.assets_by_universe["US_INDEX"]}
    assert us_idx_syms.issubset(us_full_syms)

    # Every symbol passes PIT invariants and zero bars leak into sealed holdout
    assert len(dataset.pit_reports_by_symbol) == 56
    for sym, pit_rep in dataset.pit_reports_by_symbol.items():
        assert pit_rep.valid is True, f"PIT validation failed for {sym}"

    for uni_assets in dataset.assets_by_universe.values():
        for asset in uni_assets:
            for bar in asset.bars:
                td = str(bar["trade_date"])
                assert td < holdout_start
                if asset.symbol == "META":
                    assert td >= "2022-06-09"
                assert bar["bar_closed"] is True
                ts = int(bar["timestampUtcSec"])
                assert 0 < ts < MAX_VOLATILITY_UTC_SEC_EXCLUSIVE
                assert ts == int(bar["timestamp_utc_sec"])
                assert int(bar["effective_avail_utc"]) <= int(bar["emit_utc"])
                if bar["iv30"] is not None:
                    assert math.isfinite(float(bar["iv30"])) and float(bar["iv30"]) > 0.0
                    assert str(bar["iv30_trade_date"]) <= td
                    staleness = int(bar["iv30_staleness_sessions"])
                    assert 0 <= staleness <= DEFAULT_MAX_IV_STALENESS_SESSIONS

    # Direct holdout barrier breach via date list must raise HoldoutBarrierBreachError
    with pytest.raises(HoldoutBarrierBreachError):
        assert_bars_respect_holdout_barrier(
            ["2026-05-26", "2026-05-27", "2026-05-28"],
            phase="CONFIRMATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=False,
        )

    # Direct holdout barrier breach via bar dicts must raise HoldoutBarrierBreachError
    with pytest.raises(HoldoutBarrierBreachError):
        assert_bars_respect_holdout_barrier(
            [{"trade_date": "2026-05-27"}, {"trade_date": "2026-06-02"}],
            phase="CONFIRMATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=False,
        )

    # Attempting allow_holdout=True in CONFIRMATORY must raise HoldoutBarrierBreachError
    with pytest.raises(HoldoutBarrierBreachError):
        load_pit_volatility_dataset(
            data_root=default_oracle_data_root(),
            phase="CONFIRMATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=True,
            symbols_filter=("SPY",),
        )

    # Strict raw-file barrier check must raise HoldoutBarrierBreachError on files containing holdout dates
    with pytest.raises(HoldoutBarrierBreachError):
        load_pit_volatility_dataset(
            data_root=default_oracle_data_root(),
            phase="CONFIRMATORY",
            sealed_holdout_start=holdout_start,
            allow_holdout=False,
            symbols_filter=("SPY",),
            fail_on_holdout_rows_in_file=True,
        )

    # Runner must also block authorize_final_holdout=True while manifest.phase == CONFIRMATORY
    with pytest.raises(HoldoutBarrierBreachError):
        run_empirical_validation(
            manifest_path=MANIFEST_PATH,
            report_dir=tmp_path / "forbidden_ho",
            symbols_filter=("SPY",),
            verify_snapshot_sha=False,
            authorize_final_holdout=True,
            n_boot_override=40,
        )


def test_byma_lite_honest_data_unavailable_and_causal_orats_iv30_alignment(tmp_path: Path) -> None:
    """Verify honest BYMA_LITE DATA_UNAVAILABLE (zero fabrication) and causal ORATS IV30 zero-backfill & SLA=5."""
    # 1. Direct unit test of align_orats_iv30_causally (immutability, zero back-fill, SLA=5, post-close causality)
    base_ts = 1_700_082_000  # 2023-11-15T21:00:00Z (~16:00 ET close)
    day_sec = 86_400
    dates = [f"2023-11-{15 + i:02d}" for i in range(9)]
    input_bars = [
        {"trade_date": d, "timestampUtcSec": base_ts + i * day_sec, "close": 100.0 + i}
        for i, d in enumerate(dates)
    ]
    snapshot_input = copy.deepcopy(input_bars)

    # Observations:
    # - None on day 0 (2023-11-15) -> must stay None (ZERO back-fill from day 1!)
    # - Valid pre-close obs on day 1 (2023-11-16, updated 14 min before close) -> staleness 0 on day 1,
    #   carried on days 2..6 (staleness 1..5 <= 5), DROPPED on day 7 (staleness 6 > 5)!
    # - Post-close obs on day 8 (2023-11-23, updated 30 min AFTER close) -> REJECTED on day 8 (post_close_breach)!
    obs = [
        OratsIv30Observation(
            trade_date=dates[1],
            iv30_dec=0.25,
            updated_at_utc_sec=base_ts + 1 * day_sec - 840,
            updated_at_raw="2023-11-16T20:46:00Z",
        ),
        OratsIv30Observation(
            trade_date=dates[8],
            iv30_dec=0.40,
            updated_at_utc_sec=base_ts + 8 * day_sec + 1800,
            updated_at_raw="2023-11-23T21:30:00Z",
        ),
    ]

    aligned, stats = align_orats_iv30_causally(
        input_bars,
        obs,
        max_iv_staleness_sessions=DEFAULT_MAX_IV_STALENESS_SESSIONS,
        tenor_trading_days=ORATS_IV30_TENOR_TRADING_DAYS,
    )

    # Pure function: must not mutate input bars
    assert input_bars == snapshot_input
    assert len(aligned) == len(dates)

    # Day 0: zero back-fill
    assert aligned[0]["iv30"] is None
    assert aligned[0]["iv30_trade_date"] is None
    assert aligned[0]["iv30_staleness_sessions"] is None
    assert aligned[0]["iv30_tenor_trading_days"] is None

    # Day 1: exact match
    assert aligned[1]["iv30"] == pytest.approx(0.25)
    assert aligned[1]["iv30_trade_date"] == dates[1]
    assert aligned[1]["iv30_staleness_sessions"] == 0
    assert aligned[1]["iv30_tenor_trading_days"] == pytest.approx(21.0)

    # Days 2..6: causal forward carry within SLA (staleness 1..5)
    for lag in range(1, 6):
        b = aligned[1 + lag]
        assert b["iv30"] == pytest.approx(0.25)
        assert b["iv30_trade_date"] == dates[1]
        assert b["iv30_staleness_sessions"] == lag

    # Day 7: staleness = 6 > 5 -> dropped to None
    assert aligned[7]["iv30"] is None
    assert aligned[7]["iv30_trade_date"] is None
    assert aligned[7]["iv30_staleness_sessions"] is None

    # Day 8: post-close observation blocked, fallback to day 1 is stale (lag=7 > 5) -> None
    assert aligned[8]["iv30"] is None
    assert stats["exact_date_sessions"] == 1
    assert stats["carried_sessions"] == 5
    assert stats["valid_sessions"] == 6
    assert stats["stale_dropped_sessions"] == 2
    assert stats["missing_sessions"] == 3
    assert stats["post_close_breaches"] == 1

    # Post-close observation from day 8 IS causally visible on day 9 (staleness 1 <= 5)
    bars_plus_next = list(input_bars) + [
        {"trade_date": "2023-11-24", "timestampUtcSec": base_ts + 9 * day_sec, "close": 109.0}
    ]
    aligned_next, stats_next = align_orats_iv30_causally(bars_plus_next, obs)
    assert aligned_next[8]["iv30"] is None
    assert aligned_next[9]["iv30"] == pytest.approx(0.40)
    assert aligned_next[9]["iv30_trade_date"] == dates[8]
    assert aligned_next[9]["iv30_staleness_sessions"] == 1
    assert stats_next["post_close_breaches"] == 1

    # 2. Mini sandbox on disk with 0 BYMA_LITE/ADR_DUAL files and 0 ORATS files -> honest DATA_UNAVAILABLE / VRP_DATA_UNAVAILABLE
    fake_root = tmp_path / "mini_oracle_no_byma"
    (fake_root / "config").mkdir(parents=True)
    (fake_root / "data" / "canonical" / "rth_1D").mkdir(parents=True)
    (fake_root / "data" / "events" / "corporate_actions").mkdir(parents=True)

    real_root = default_oracle_data_root()
    for sym in ("SPY", "AAPL"):
        df = pl.read_parquet(real_root / "data" / "canonical" / "rth_1D" / f"{sym}.parquet").filter(
            pl.col("trade_date") < "2026-05-28"
        )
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
    (fake_root / "config" / "pilot_universe.json").write_text(json.dumps(mini_uni, indent=2), encoding="utf-8")

    mini_ds = load_pit_volatility_dataset(
        data_root=fake_root,
        phase="CONFIRMATORY",
        sealed_holdout_start="2026-05-28",
        allow_holdout=False,
    )
    mini_sum = mini_ds.audit_summary
    assert mini_sum.universes_available == ("US_FULL", "US_INDEX")
    assert mini_sum.universes_unavailable == ("ADR_DUAL", "BYMA_LITE")
    assert len(mini_ds.assets_by_universe["BYMA_LITE"]) == 0
    assert mini_sum.iv30_coverage_by_universe["BYMA_LITE"].status == "DATA_UNAVAILABLE"
    assert mini_sum.iv30_coverage_by_universe["BYMA_LITE"].coverage_ratio is None
    assert mini_sum.iv30_coverage_by_universe["ADR_DUAL"].status == "DATA_UNAVAILABLE"
    assert mini_sum.iv30_available is False
    assert mini_sum.iv30_status == "VRP_DATA_UNAVAILABLE"
    assert mini_sum.iv30_coverage_by_universe["US_FULL"].status == "VRP_DATA_UNAVAILABLE"
    assert mini_sum.iv30_valid_sessions_total == 0

    # End-to-end runner on sandbox without BYMA_LITE/ADR_DUAL/ORATS must emit honest DATA_UNAVAILABLE / VRP_DATA_UNAVAILABLE
    mini_rep = run_empirical_validation(
        manifest_path=MANIFEST_PATH,
        report_dir=tmp_path / "mini_report_out",
        data_root=fake_root,
        verify_snapshot_sha=False,
        n_boot_override=60,
    )
    assert mini_rep["dataset_audit"]["universes_available"] == ["US_FULL", "US_INDEX"]
    assert mini_rep["dataset_audit"]["universes_unavailable"] == ["ADR_DUAL", "BYMA_LITE"]
    assert mini_rep["vrp_audit"]["status"] == "VRP_DATA_UNAVAILABLE"
    assert mini_rep["causal_cones_audit"]["by_universe"]["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"
    for cell in mini_rep["cells"]:
        if cell["universe"] in ("ADR_DUAL", "BYMA_LITE"):
            assert cell["status"] == "DATA_UNAVAILABLE"
            assert cell["resolution"] == "INSUFFICIENT_EVIDENCE"
            assert cell["implement_authorized"] is False
            assert cell["n_symbols"] == 0

    # 3. Verify real ORATS IV30 coverage across real universes + BYMA_LITE DATA_UNAVAILABLE
    real_ds = load_pit_volatility_dataset(
        data_root=real_root,
        phase="CONFIRMATORY",
        sealed_holdout_start="2026-05-28",
        allow_holdout=False,
    )
    rs = real_ds.audit_summary
    assert rs.iv30_available is True
    assert rs.iv30_status == "AVAILABLE"
    assert rs.iv30_valid_sessions_total == 67_531
    assert rs.orats_post_close_breaches == 0
    assert rs.iv30_coverage_by_universe["US_FULL"].status == "AVAILABLE"
    assert rs.iv30_coverage_by_universe["US_FULL"].iv30_valid_sessions == 51_820
    assert rs.iv30_coverage_by_universe["US_INDEX"].status == "AVAILABLE"
    assert rs.iv30_coverage_by_universe["US_INDEX"].iv30_valid_sessions == 8_076
    assert rs.iv30_coverage_by_universe["US_INDEX"].coverage_ratio == pytest.approx(1.0)
    assert rs.iv30_coverage_by_universe["ADR_DUAL"].status == "AVAILABLE"
    assert rs.iv30_coverage_by_universe["ADR_DUAL"].iv30_valid_sessions == 15_711
    assert rs.iv30_coverage_by_universe["BYMA_LITE"].status == "DATA_UNAVAILABLE"
    assert rs.iv30_coverage_by_universe["BYMA_LITE"].admitted_sessions == 0
    assert rs.iv30_coverage_by_universe["BYMA_LITE"].coverage_ratio is None


def test_experiment_registry_single_shot_sealed_holdout_lock(tmp_path: Path) -> None:
    """Verify ExperimentRegistry single-shot sealed_holdout lock blocks a second shot (unit + end-to-end runner)
    without ever touching real >= 2026-05-28 sealed holdout bars."""
    prereg = load_dr1_empirical_manifest(MANIFEST_PATH)

    # Part A: Direct ExperimentRegistry lock verification
    reg_db_unit = tmp_path / "dr1_holdout_lock_unit.duckdb"
    ho_core = prereg.manifest.to_canonical_dict()
    ho_core["experiment_id"] = "dr1_empirical_v1_holdout_lock_unit"
    ho_core["phase"] = "HOLD_OUT_EVALUATION"
    ho_core["train_window"] = ["2021-01-15", "2023-12-29"]
    ho_core["validation_window"] = ["2024-01-02", "2024-12-31"]
    ho_core["sealed_holdout"] = ["2025-01-02", "2026-05-27"]
    ho_manifest = ExperimentManifest.from_dict(ho_core)

    with ExperimentRegistry(reg_db_unit) as registry:
        conf_rec = registry.record_trial(
            prereg.manifest,
            trial_id="dr1_conf_trial_1",
            status="INCONCLUSIVE",
            metrics={"qlike_gain": 0.01},
            used_sealed_holdout=False,
            recorded_at_utc="2026-12-02T16:40:00Z",
        )
        assert conf_rec.used_sealed_holdout is False
        assert registry.is_holdout_consumed(prereg.manifest.holdout_key) is False
        assert registry.is_holdout_consumed(ho_manifest.holdout_key) is False

        first_ho = registry.record_trial(
            ho_manifest,
            trial_id="dr1_ho_shot_1",
            status="FAILED",
            metrics={"qlike_gain": -0.002},
            used_sealed_holdout=True,
            recorded_at_utc="2026-12-02T16:41:00Z",
        )
        assert first_ho.used_sealed_holdout is True
        assert registry.is_holdout_consumed(ho_manifest.holdout_key) is True

        with pytest.raises(SealedHoldoutAlreadyConsumedError):
            registry.record_trial(
                ho_manifest,
                trial_id="dr1_ho_shot_2",
                status="PASSED",
                metrics={"qlike_gain": 0.05},
                used_sealed_holdout=True,
                recorded_at_utc="2026-12-02T16:42:00Z",
            )

        # Even a different experiment_id sharing the exact same holdout_key MUST stay blocked
        ho_core_2 = dict(ho_core)
        ho_core_2["experiment_id"] = "dr1_empirical_v1_holdout_retry_attempt"
        ho_manifest_2 = ExperimentManifest.from_dict(ho_core_2)
        assert ho_manifest_2.holdout_key == ho_manifest.holdout_key
        with pytest.raises(SealedHoldoutAlreadyConsumedError):
            registry.record_trial(
                ho_manifest_2,
                trial_id="dr1_ho_shot_3",
                status="PASSED",
                metrics={"qlike_gain": 0.08},
                used_sealed_holdout=True,
                recorded_at_utc="2026-12-02T16:43:00Z",
            )

    # Part B: End-to-end runner holdout lock on strictly pre-2026-05-28 sandbox
    fake_root = tmp_path / "sandbox_ho_oracle"
    (fake_root / "config").mkdir(parents=True)
    (fake_root / "data" / "canonical" / "rth_1D").mkdir(parents=True)
    (fake_root / "data" / "events" / "corporate_actions").mkdir(parents=True)

    real_root = default_oracle_data_root()
    for sym in ("SPY", "AAPL"):
        df = pl.read_parquet(real_root / "data" / "canonical" / "rth_1D" / f"{sym}.parquet").filter(
            pl.col("trade_date") < "2026-05-28"
        )
        df.write_parquet(fake_root / "data" / "canonical" / "rth_1D" / f"{sym}.parquet")

    mini_uni = {
        "schema_version": 1,
        "selection_mode": "RETROSPECTIVE_QUOTA",
        "instruments": [
            {"ticker": "SPY", "asset_class": "US_ETF", "stratum": "US_ETF", "is_delisted": False},
            {"ticker": "AAPL", "asset_class": "US_EQUITY", "stratum": "MEGA_CAP", "is_delisted": False},
        ],
    }
    (fake_root / "config" / "pilot_universe.json").write_text(json.dumps(mini_uni, indent=2), encoding="utf-8")

    raw_env = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    raw_env["experiment_id"] = "dr1_empirical_v1_holdout_lock_e2e"
    raw_env["phase"] = "HOLD_OUT_EVALUATION"
    raw_env["train_window"] = ["2021-01-15", "2023-12-29"]
    raw_env["validation_window"] = ["2024-01-02", "2024-12-31"]
    raw_env["sealed_holdout"] = ["2025-01-02", "2026-05-27"]
    raw_env["date_range_train_val"] = ["2021-01-15", "2024-12-31"]
    raw_env["date_range_sealed_holdout"] = ["2025-01-02", "2026-05-27"]
    sealed_ho_env = _build_resigned_envelope(raw_env, resign_manifest=True)

    ho_manifest_path = tmp_path / "holdout_manifest_e2e.json"
    ho_manifest_path.write_text(
        json.dumps(sealed_ho_env, indent=2, sort_keys=True, allow_nan=False), encoding="utf-8"
    )

    reg_db_e2e = tmp_path / "dr1_holdout_lock_e2e.duckdb"

    # Without authorize_final_holdout=True, runner must refuse HOLD_OUT_EVALUATION
    with pytest.raises(HoldoutBarrierBreachError):
        run_empirical_validation(
            manifest_path=ho_manifest_path,
            report_dir=tmp_path / "ho_unauth",
            data_root=fake_root,
            registry_path=reg_db_e2e,
            verify_snapshot_sha=False,
            allow_small_sample_test_splits=True,
            authorize_final_holdout=False,
            n_boot_override=40,
        )

    # First authorized shot consumes holdout_key
    first_rep = run_empirical_validation(
        manifest_path=ho_manifest_path,
        report_dir=tmp_path / "ho_run_1",
        data_root=fake_root,
        registry_path=reg_db_e2e,
        verify_snapshot_sha=False,
        allow_small_sample_test_splits=True,
        authorize_final_holdout=True,
        n_boot_override=40,
    )
    assert first_rep["used_sealed_holdout"] is True
    assert first_rep["is_holdout_consumed"] is True

    # Second shot on same holdout_key MUST raise SealedHoldoutAlreadyConsumedError
    with pytest.raises(SealedHoldoutAlreadyConsumedError):
        run_empirical_validation(
            manifest_path=ho_manifest_path,
            report_dir=tmp_path / "ho_run_2",
            data_root=fake_root,
            registry_path=reg_db_e2e,
            verify_snapshot_sha=False,
            allow_small_sample_test_splits=True,
            authorize_final_holdout=True,
            n_boot_override=40,
        )


def test_deterministic_reproducibility_and_strict_json_on_real_subset(tmp_path: Path) -> None:
    """Two independent runs on the identical real symbol subset must emit byte-identical JSON, MD, and report_sha256."""
    subset = ("SPY", "AAPL", "MELI", "SIVB")
    dir_1 = tmp_path / "run_1"
    dir_2 = tmp_path / "run_2"

    rep_1 = run_empirical_validation(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_1,
        symbols_filter=subset,
        verify_snapshot_sha=False,
        n_boot_override=100,
    )
    rep_2 = run_empirical_validation(
        manifest_path=MANIFEST_PATH,
        report_dir=dir_2,
        symbols_filter=subset,
        verify_snapshot_sha=False,
        n_boot_override=100,
    )

    assert rep_1["report_sha256"] == rep_2["report_sha256"]
    assert len(rep_1["report_sha256"]) == 64
    assert rep_1["used_sealed_holdout"] is False
    assert rep_1["is_holdout_consumed"] is False
    assert rep_1["pit_valid"] is True
    assert rep_1["dag_valid"] is True
    assert rep_1["causal_truncation_audit"]["all_passed"] is True
    assert rep_1["causal_truncation_audit"]["max_abs_diff"] == 0.0
    assert rep_1["causal_truncation_audit"]["har_max_abs_diff"] == 0.0
    assert rep_1["causal_truncation_audit"]["cones_max_abs_diff"] == 0.0
    assert "data_root_resolved" not in rep_1["dataset_audit"]

    text_1 = (dir_1 / "dr1_empirical_v1_report.json").read_text(encoding="utf-8")
    text_2 = (dir_2 / "dr1_empirical_v1_report.json").read_text(encoding="utf-8")
    assert text_1 == text_2

    md_1 = (dir_1 / "dr1_empirical_v1_report.md").read_text(encoding="utf-8")
    md_2 = (dir_2 / "dr1_empirical_v1_report.md").read_text(encoding="utf-8")
    assert md_1 == md_2

    # Strict JSON round-trip with allow_nan=False and zero secrets/local paths
    parsed = json.loads(text_1, parse_constant=_strict_no_nan_constant)
    dumped = json.dumps(parsed, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped and "Infinity" not in dumped
    assert SECRET_AND_LOCAL_PATH_RE.search(text_1) is None
    assert SECRET_AND_LOCAL_PATH_RE.search(md_1) is None

    # Verify self-hash matches payload without report_sha256
    verify_copy = dict(parsed)
    declared_sha = verify_copy.pop("report_sha256")
    assert compute_report_sha256(verify_copy) == declared_sha


def test_real_empirical_report_on_disk_integrity_pvals_causality_and_honest_verdict() -> None:
    """Full audit of committed-style research/volatility_vrp/reports/dr1_empirical_v1_report.{json,md} on disk."""
    assert REPORT_JSON_PATH.is_file(), f"Missing real DR-1 report JSON at {REPORT_JSON_PATH}"
    assert REPORT_MD_PATH.is_file(), f"Missing real DR-1 report Markdown at {REPORT_MD_PATH}"

    prereg = load_dr1_empirical_manifest(MANIFEST_PATH)
    holdout_start = prereg.manifest.sealed_holdout[0]
    assert holdout_start == "2026-05-28"

    raw_json_text = REPORT_JSON_PATH.read_text(encoding="utf-8")
    raw_md_text = REPORT_MD_PATH.read_text(encoding="utf-8")
    report = json.loads(raw_json_text, parse_constant=_strict_no_nan_constant)

    # 1. Strict JSON (allow_nan=False), canonical self-hash, and zero secrets/local paths
    dumped = json.dumps(report, sort_keys=True, allow_nan=False)
    assert "NaN" not in dumped and "Infinity" not in dumped
    verify_copy = dict(report)
    declared_sha = verify_copy.pop("report_sha256")
    assert len(declared_sha) == 64
    assert compute_report_sha256(verify_copy) == declared_sha
    assert SECRET_AND_LOCAL_PATH_RE.search(raw_json_text) is None
    assert SECRET_AND_LOCAL_PATH_RE.search(raw_md_text) is None
    assert "data_root_resolved" not in report["dataset_audit"]

    # Markdown report embeds exact cryptographic seals
    for expected_seal in (
        declared_sha,
        prereg.manifest_sha256,
        prereg.envelope_sha256,
        prereg.data_snapshot_version,
        prereg.code_git_commit_sha,
    ):
        assert expected_seal in raw_md_text

    # 2. Identity, provenance seals, holdout barrier & PIT/DAG/truncation invariants
    assert report["owner_engine"] == "DR-1"
    assert report["experiment_id"] == prereg.manifest.experiment_id
    assert report["phase"] == "CONFIRMATORY"
    assert report["manifest_sha256"] == prereg.manifest_sha256
    assert report["envelope_sha256"] == prereg.envelope_sha256
    assert report["code_git_commit_sha"] == prereg.code_git_commit_sha
    assert report["used_sealed_holdout"] is False
    assert report["is_holdout_consumed"] is False
    assert report["sealed_holdout"] == ["2026-05-28", "2026-11-24"]
    assert report["pit_valid"] is True
    assert report["dag_valid"] is True

    audit = report["dataset_audit"]
    assert audit["data_snapshot_sha256"] == prereg.data_snapshot_version
    assert audit["selection_mode"] == "RETROSPECTIVE_QUOTA"
    assert audit["symbols_loaded"] == 56
    assert audit["delisted_count"] == 11
    assert audit["date_min"] == "2021-01-15"
    assert audit["date_max"] == "2026-05-27"
    assert audit["date_max"] < holdout_start
    assert audit["rows_total"] == 73_692
    assert audit["rows_admitted"] == 67_874
    assert audit["rows_quarantined"] == 148
    assert audit["holdout_rows_excluded"] == 5_670
    assert audit["orats_holdout_rows_excluded"] == 5_667
    assert audit["orats_post_close_breaches"] == 0
    assert audit["universes_available"] == ["US_FULL", "US_INDEX", "ADR_DUAL"]
    assert audit["universes_unavailable"] == ["BYMA_LITE"]

    trunc = report["causal_truncation_audit"]
    assert trunc["all_passed"] is True
    assert trunc["tol"] == 0.0
    assert trunc["max_abs_diff"] == 0.0
    assert trunc["har_max_abs_diff"] == 0.0
    assert trunc["cones_max_abs_diff"] == 0.0
    assert trunc["n_symbols_checked"] >= 8
    assert len(trunc["delisted_symbols_checked"]) >= 2

    # 3. Joint multiplicity & bootstrap p-value lower bound >= 1/(B+1)
    joint = report["joint_multiplicity"]
    n_boot = int(joint["n_boot"])
    assert n_boot == 2000
    assert joint["n_hypotheses"] == 12
    min_p_bound = 1.0 / float(n_boot + 1) - 1e-12

    for rw_key in (
        "romano_wolf_qlike_vs_rw20",
        "romano_wolf_qlike_vs_expanding_mean",
        "romano_wolf_mse_vs_rw20",
        "romano_wolf_mse_vs_expanding_mean",
    ):
        for p_map_key in ("raw_p_values", "adjusted_p_values"):
            p_map = joint[rw_key][p_map_key]
            assert len(p_map) == 12
            for hyp_k, p_val in p_map.items():
                assert min_p_bound <= float(p_val) <= 1.0, f"{rw_key}.{p_map_key}[{hyp_k}]={p_val}"

    for spa_key in (
        "spa_joint_qlike_vs_rw20",
        "spa_joint_qlike_vs_expanding_mean",
        "spa_joint_mse_vs_rw20",
        "spa_joint_mse_vs_expanding_mean",
    ):
        spa = joint[spa_key]
        assert spa["evaluated"] is True
        p_l, p_c, p_u = float(spa["p_lower"]), float(spa["p_consistent"]), float(spa["p_upper"])
        assert min_p_bound <= p_l <= p_c + 1e-12
        assert p_c <= p_u + 1e-12
        assert p_u <= 1.0

    # 4. Per-cell coherence, zero holdout dates in folds, and p-value floor
    cells = report["cells"]
    assert len(cells) == 16  # 4 universes x 4 horizons
    eval_cells = [c for c in cells if c["status"] == "EVALUATED"]
    unavail_cells = [c for c in cells if c["status"] == "DATA_UNAVAILABLE"]
    assert len(eval_cells) == 12  # US_FULL x 4 + US_INDEX x 4 + ADR_DUAL x 4
    assert len(unavail_cells) == 4  # BYMA_LITE x 4

    for u_cell in unavail_cells:
        assert u_cell["universe"] == "BYMA_LITE"
        assert u_cell["n_symbols"] == 0
        assert u_cell["resolution"] == "INSUFFICIENT_EVIDENCE"
        assert u_cell["implement_authorized"] is False

    for cell in eval_cells:
        h_bars = int(cell["horizon_bars"])
        assert cell["zero_label_overlap"] is True
        assert int(cell["effective_embargo_bars"]) >= h_bars
        assert int(cell["n_folds"]) == 4
        assert int(cell["n_oos_dates"]) == 504
        assert int(cell["n_oos_observations"]) > 0

        # Zero holdout dates in any fold window
        for fold in cell["folds"]:
            for win_key in ("train_window", "cal_window", "test_window"):
                win = fold[win_key]
                if win is not None:
                    assert str(win[0]) < holdout_start
                    assert str(win[1]) < holdout_start

        # Coherent metrics
        m = cell["metrics"]
        assert m["qlike_har"] >= 0.0 and math.isfinite(m["qlike_har"])
        assert m["qlike_rw20"] >= 0.0 and math.isfinite(m["qlike_rw20"])
        assert m["qlike_expanding_mean"] >= 0.0 and math.isfinite(m["qlike_expanding_mean"])
        assert m["mse_har"] >= 0.0 and math.isfinite(m["mse_har"])
        assert m["mse_rw20"] >= 0.0 and math.isfinite(m["mse_rw20"])
        assert m["mse_expanding_mean"] >= 0.0 and math.isfinite(m["mse_expanding_mean"])
        assert m["pooled_qlike_gain_vs_rw20"] == pytest.approx(m["qlike_rw20"] - m["qlike_har"], abs=1e-12)
        assert m["pooled_qlike_gain_vs_expanding_mean"] == pytest.approx(
            m["qlike_expanding_mean"] - m["qlike_har"], abs=1e-12
        )
        assert m["mean_daily_qlike_gain_vs_rw20"] == pytest.approx(
            m["mean_daily_qlike_rw20"] - m["mean_daily_qlike_har"], abs=1e-12
        )
        assert m["mean_daily_qlike_gain_vs_expanding_mean"] == pytest.approx(
            m["mean_daily_qlike_expanding_mean"] - m["mean_daily_qlike_har"], abs=1e-12
        )
        assert m["net_qlike_skill_min_vs_baselines"] == pytest.approx(
            min(m["mean_daily_qlike_gain_vs_rw20"], m["mean_daily_qlike_gain_vs_expanding_mean"]),
            abs=1e-12,
        )

        # Prospective power coherence (ex-ante Fold-0 train sigma)
        pwr = cell["prospective_power"]
        assert pwr["is_prospective_only"] is True
        assert math.isfinite(pwr["ex_ante_sigma_qlike_vs_rw20"]) and pwr["ex_ante_sigma_qlike_vs_rw20"] > 0.0
        assert 0.0 <= float(pwr["power_at_mre"]) <= 1.0

        # All resampling / multiplicity p-values respect >= 1/(B+1)
        inf = cell["inference"]
        p_checks = [
            inf["p_romano_wolf_qlike_vs_rw20"],
            inf["p_romano_wolf_qlike_vs_expanding_mean"],
            inf["p_romano_wolf_mse_vs_rw20"],
            inf["p_romano_wolf_mse_vs_expanding_mean"],
            inf["circular_shift_vs_rw20"]["p_value"],
            inf["circular_shift_neg_qlike"]["p_value"],
        ]
        for spa_k in (
            "spa_qlike_vs_rw20",
            "spa_qlike_vs_expanding_mean",
            "spa_mse_vs_rw20",
            "spa_mse_vs_expanding_mean",
        ):
            spa_obj = inf[spa_k]
            p_checks.extend([spa_obj["p_lower"], spa_obj["p_consistent"], spa_obj["p_upper"]])
        for p_val in p_checks:
            assert min_p_bound <= float(p_val) <= 1.0

        for mcs_metric in ("qlike", "mse_pct2"):
            assert len(cell["mcs_95"][mcs_metric]["included_names"]) >= 1
            for m_p in cell["mcs_95"][mcs_metric]["p_values"].values():
                assert min_p_bound <= float(m_p) <= 1.0

    # 5. Direct single-asset SPY Clark-West parity check (exact 1D parity <= 1e-12)
    spy_cw = report["spy_single_asset_clark_west_audit"]
    assert set(spy_cw.keys()) == {"H2", "H5", "H10", "H15"}
    for hk, cw_entry in spy_cw.items():
        assert float(cw_entry["panel_helper_t_stat_parity_abs_diff"]) <= 1e-12, hk

    # 6. Diagnostic-only CPCV / PBO labels & descriptive Cones / ORATS VRP audit integrity
    for uni_name in ("US_FULL", "US_INDEX", "ADR_DUAL"):
        u_diag = report["universe_diagnostics"][uni_name]
        assert u_diag["cpcv_diagnostic"]["is_chronological_simulation"] is False
        assert u_diag["cpcv_diagnostic"]["usage"] == "EXPERIMENT_ONLY_DIAGNOSTIC"
        assert u_diag["pbo_cscv_horizons_diagnostic"]["is_chronological_simulation"] is False
        assert u_diag["pbo_cscv_models_h5_diagnostic"]["is_chronological_simulation"] is False
    assert report["universe_diagnostics"]["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"

    cones = report["causal_cones_audit"]
    assert cones["governance"] == dict(VOLATILITY_CONTEXT_GOVERNANCE_META)
    assert cones["by_universe"]["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"

    vrp = report["vrp_audit"]
    assert vrp["status"] == "EVALUATED"
    assert vrp["orats_post_close_breaches"] == 0
    assert vrp["by_universe"]["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"
    for uni_name in ("US_FULL", "US_INDEX", "ADR_DUAL"):
        h21 = vrp["by_universe"][uni_name]["horizons"]["H21"]
        assert h21["mean_tenor_mismatch_trading_days"] == pytest.approx(0.0, abs=1e-12)
        assert h21["status_counts"]["VALID"] > 0

    # 7. Honest global decision & strict Level-3 governance
    g_dec = report["global_decision"]
    assert g_dec["implement_authorized"] == any(c["implement_authorized"] for c in eval_cells)
    assert g_dec["decision"] in (
        "IMPLEMENT_CANDIDATE",
        "REJECT",
        "CONTEXT_ONLY",
        "INCONCLUSIVE",
        "BLOCKED_UNDERPOWERED",
        "BLOCKED_CAUSALITY",
        "BLOCKED_GOVERNANCE",
    )
    assert g_dec["implement_authorized"] is False
    assert g_dec["decision"] == "BLOCKED_UNDERPOWERED"
    assert g_dec["resolution"] == "INSUFFICIENT_EVIDENCE"
    assert report["governance"] == dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META)
    assert report["governance"] == {
        "regimeTag": "EXPERIMENT_ONLY",
        "executionAuthorized": False,
        "validationStage": "UNVALIDATED_CORE",
    }
