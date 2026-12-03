"""F3-9 real-disk integration and independent Decimal baseline references.

Adversarial rows exist ONLY in tests. The exact-artifact request keeps the
explicit independent Python reference here rather than creating tools/fixtures
outside the authorized directory. Wilder is checked by its closed-form weights,
not by copying the implementation's recurrence. RV uses Decimal logarithms;
YTD uses an independently grouped Decimal weighted mean. Absolute tol=1e-9.
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import replace
from datetime import date, datetime, timezone
from decimal import Decimal, localcontext
import hashlib
import json
import math
from pathlib import Path

import numpy as np
import polars as pl
import pytest

from structural_context import (
    DR1_FEATURE_SPECS, JointInput, MAX_TRADE_DATE, SEALED_HOLDOUT,
    assert_pit_dates, atr14, avwap_ytd, compute_baselines, joint_truncation_audit,
    load_pit_inventory, rv_cc, validate_dr1_dag,
)
from structural_context.feature_dag import REQUIRED_REAL_SYMBOLS, perturb_joint_future
from structural_context.pit_inventory import digest_json, strict_dumps
from structural_context.run_f3_9_foundation import (
    BASELINES_PRESERVED, CONVENTIONS, MANIFEST_PATH, PACKAGE_ROOT, REPORT_STEM,
    assert_no_secrets, code_file_hashes, load_manifest, run_foundation, seal_manifest,
    strict_loads, validate_manifest, verify_artifacts,
)
from validation_harness import (
    REQUIRED_MANIFEST_FIELDS, ExperimentManifest, HoldoutBarrierBreachError,
    ManifestValidationError, causal_replay_and_truncation_test,
)

ORACLE = PACKAGE_ROOT.parent / "avwap_oracle"


@pytest.fixture(scope="module")
def inventory():
    return load_pit_inventory()


@pytest.fixture(scope="module")
def replays(inventory):
    return joint_truncation_audit(inventory)


def test_f3_9_manifest_20_fields_governance_and_tamper_detection():
    env = load_manifest()
    core = validate_manifest(env)
    assert len(REQUIRED_MANIFEST_FIELDS) == len(core.to_canonical_dict()) == 20
    assert ExperimentManifest.from_dict({k: env[k] for k in REQUIRED_MANIFEST_FIELDS}).canonical_sha256() == env["manifest_sha256"]
    assert env["owner_engine"] == "DR-1"
    assert env["phase"] == "EXPLORATORY"
    assert env["governance_decision"] == "BLOCKED_EXPLORATORY"
    for flag in ("implement_authorized", "used_sealed_holdout", "is_holdout_consumed"):
        assert env[flag] is False
    assert env["universe_selection_mode"] == "RETROSPECTIVE_QUOTA"
    assert env["horizon_bars_family"] == [2, 5, 10, 15]
    assert env["baselines_preserved"] == BASELINES_PRESERVED
    assert env["baseline_conventions"] == CONVENTIONS
    assert env["baseline_conventions"]["RV_CC"]["annualization_factor"] == 1.0
    assert env["float_snapshots"]["pit_eligible"] is False
    assert env["code_file_sha256"] == code_file_hashes()
    assert env["envelope_sha256"] == hashlib.sha256(json.dumps(
        {k: v for k, v in env.items() if k != "envelope_sha256"},
        sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    for field in ("owner_engine", "hypothesis", "data_snapshot_version", "report_sha256"):
        altered = deepcopy(env)
        altered[field] = "tampered"
        with pytest.raises(ManifestValidationError):
            validate_manifest(altered)
    # Re-sealing cannot authorize a governance or numerical convention change.
    for field, value in (("implement_authorized", True), ("used_sealed_holdout", True),
                         ("is_holdout_consumed", True), ("phase", "CONFIRMATORY")):
        altered = seal_manifest({**env, field: value})
        with pytest.raises(ManifestValidationError):
            validate_manifest(altered)
    altered = deepcopy(env)
    altered["baseline_conventions"]["RV_CC"]["subtract_mean"] = True
    with pytest.raises(ManifestValidationError):
        validate_manifest(seal_manifest(altered))
    for token in ("NaN", "Infinity", "-Infinity"):
        with pytest.raises(ValueError):
            strict_loads('{"value":' + token + '}')
    with pytest.raises(ValueError, match="Duplicate"):
        strict_loads('{"x":1,"x":2}')


def test_sealed_holdout_barrier_zero_rows_and_breach_rejection(inventory):
    for series in inventory.series.values():
        assert all(d <= MAX_TRADE_DATE for d in series.trade_dates)
        assert all(e["effective_date"] <= MAX_TRADE_DATE for e in series.splits)
        assert all(set(b) == {"time", "open", "high", "low", "close", "volume"} for b in series.bars)
        assert all(isinstance(b["time"], int) and b["time"] < 10_000_000_000 for b in series.bars)
    for rows in inventory.iv30.values():
        assert all(r["trade_date"] <= MAX_TRADE_DATE for r in rows)
    h = inventory.audit["holdout_barrier"]
    assert h["max_spy_trade_date"] == h["max_ohlcv_trade_date"] == MAX_TRADE_DATE
    for source in ("ohlcv", "spy", "splits", "orats"):
        assert h[source + "_holdout_rows_loaded"] == 0
        with pytest.raises(HoldoutBarrierBreachError, match="BREACH"):
            assert_pit_dates(("2026-05-28",))
    with pytest.raises(HoldoutBarrierBreachError):
        load_pit_inventory(max_trade_date="2026-05-28")
    with pytest.raises(HoldoutBarrierBreachError):
        assert_pit_dates(("2026-11-25",))  # Post-holdout access is also forbidden.
    joint = JointInput(inventory.series["AAPL"], inventory.series["SPY"], inventory.iv30["AAPL"])
    for source in ("symbol", "spy"):
        series = getattr(joint, source)
        injected = replace(series, trade_dates=(*series.trade_dates[:-1], "2026-05-28"))
        with pytest.raises(HoldoutBarrierBreachError):
            compute_baselines(replace(joint, **{source: injected}))
    injected_orats = (*joint.orats, {"trade_date": "2026-05-28", "available_utc": 0, "iv30": 0.1})
    with pytest.raises(HoldoutBarrierBreachError):
        compute_baselines(replace(joint, orats=injected_orats))
    injected_split = replace(joint.symbol, splits=({"effective_date": "2026-05-28", "ratio": 2.0},))
    with pytest.raises(HoldoutBarrierBreachError):
        compute_baselines(replace(joint, symbol=injected_split))
    # Independent raw date-only counts, including unsafe source split rows.
    source_dates = {"ohlcv": [], "spy": [], "splits": []}
    for p in (ORACLE / "data/canonical/rth_1D").glob("*.parquet"):
        ds = pl.read_parquet(p, columns=["trade_date"])["trade_date"].to_list()
        source_dates["ohlcv"].extend(ds)
        if p.stem == "SPY":
            source_dates["spy"].extend(ds)
    for p in (ORACLE / "data/events/corporate_actions").glob("*_splits.parquet"):
        source_dates["splits"].extend(pl.read_parquet(p, columns=["effective_date"])["effective_date"].to_list())
    for source, ds in source_dates.items():
        assert h[source + "_holdout_rows_excluded"] == sum(SEALED_HOLDOUT[0] <= d <= SEALED_HOLDOUT[1] for d in ds)


def test_universe_inventory_and_byma_lite_data_unavailable_without_fabrication(inventory):
    cfg = json.loads((ORACLE / "config/pilot_universe.json").read_text())
    by_symbol = {r["ticker"]: r for r in cfg["instruments"]}
    present = {p.stem for p in (ORACLE / "data/canonical/rth_1D").glob("*.parquet")}
    assert present == set(inventory.series)
    u = inventory.audit["universes"]
    assert u["US_INDEX"]["symbols"] == ["QQQ", "SPY"]
    expected_adr = {s for s in present if by_symbol[s]["asset_class"] == "US_ADR"}
    assert set(u["ADR_DUAL"]["symbols"]) == expected_adr
    assert {"GGAL", "YPF", "MELI"} <= expected_adr
    full = present - expected_adr
    assert set(u["US_FULL"]["symbols"]) == full
    assert u["US_FULL"]["active_symbols"] == sum(not by_symbol[s]["is_delisted"] for s in full)
    assert u["US_FULL"]["delisted_symbols"] == sum(by_symbol[s]["is_delisted"] for s in full)
    assert {"SIVB", "TWTR", "ATVI"} <= {s for s in full if by_symbol[s]["is_delisted"]}
    assert u["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"
    assert u["BYMA_LITE"]["rows_admitted"] == u["BYMA_LITE"]["fabricated_rows"] == 0
    assert not list((ORACLE / "data/canonical/byma_rth_1D").glob("*.parquet"))
    for universe in u.values():
        assert universe["rows_admitted"] == sum(len(inventory.series[s].bars) for s in universe["symbols"])
        assert universe["fabricated_rows"] == 0
    f = inventory.audit["float_snapshots"]
    frame = pl.read_parquet(ORACLE / "data/snapshots/float_snapshots.parquet")
    assert f["rows_on_disk"] == frame.height
    assert f["is_point_in_time_false_rows"] == sum(v is False for v in frame["is_point_in_time"])
    assert f["pit_eligible"] is False and f["rows_admitted_as_features"] == 0
    assert "F3-14" in f["forbidden_in"]
    # Independent full-file snapshot reference, no implementation hashing helper.
    local_hashes = {}
    for relative in inventory.file_sha256:
        with (ORACLE / relative).open("rb") as stream:
            local_hashes[relative] = hashlib.file_digest(stream, "sha256").hexdigest()
    assert local_hashes == inventory.file_sha256
    expected = hashlib.sha256(json.dumps(local_hashes, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    assert inventory.data_snapshot_version == expected


def test_orats_pit_inventory_and_holdout_exclusion(inventory):
    total_excluded = 0
    for name in ("cores", "summaries", "gex_opex", "wham"):
        report = inventory.audit["orats"][name]
        paths = sorted((ORACLE / f"data/derivatives/orats_{name}").glob("*.parquet"))
        assert report["file_count"] == len(paths)
        assert report["spy_covered"] is True and report["qqq_covered"] is True
        dates = []
        exclusions = 0
        columns = set()
        covered = set()
        for p in paths:
            source = pl.read_parquet(p)
            columns.update(source.columns)
            raw_dates = source["trade_date"].to_list()
            pit = [d for d in raw_dates if d <= MAX_TRADE_DATE]
            if pit:
                covered.add(p.stem)
            dates.extend(pit)
            exclusions += sum(SEALED_HOLDOUT[0] <= d <= SEALED_HOLDOUT[1] for d in raw_dates)
            rows = inventory.orats[name][p.stem]
            assert len(rows) == len(pit)
            assert all(r["trade_date"] <= MAX_TRADE_DATE for r in rows)
        assert report["symbols_covered_pit"] == sorted(covered)
        assert report["columns_available"] == sorted(columns)
        assert report["pit_rows"] == len(dates)
        assert (report["date_min_pit"], report["date_max_pit"]) == (min(dates), max(dates))
        assert report["holdout_rows_excluded"] == exclusions
        assert report["alignment"]["eod_offset_minutes"] == -14
        total_excluded += exclusions
    assert inventory.audit["holdout_barrier"]["orats_holdout_rows_excluded"] == total_excluded
    assert "iv_30d_dec" in inventory.audit["orats"]["cores"]["columns_available"]
    assert "call_wall_strike" in inventory.audit["orats"]["gex_opex"]["columns_available"]


def test_dr1_feature_dag_kahn_valid_and_cycle_rejection():
    result = validate_dr1_dag()
    assert result.valid and not result.errors and not result.cycle_nodes
    assert len(result.topological_order) == 7
    cyclic = tuple(replace(s, upstream_feature_ids=("VOLATILITY_BASE",)) if s.feature_id == "OHLCV_PIT" else s
                   for s in DR1_FEATURE_SPECS)
    fail = validate_dr1_dag(cyclic)
    assert not fail.valid
    assert "CYCLE_DETECTED" in {e.code for e in fail.errors}
    assert fail == validate_dr1_dag(cyclic)
    edges = {(up, s.feature_id): 0 for s in DR1_FEATURE_SPECS for up in s.upstream_feature_ids}
    edges[("OHLCV_PIT", "VOLATILITY_BASE")] = -1
    with pytest.raises(ValueError, match="FUTURE_DEPENDENCY"):
        validate_dr1_dag(edge_lags=edges)


def test_joint_symbol_spy_orats_causal_truncation_exact_zero_real_symbols(inventory, replays):
    assert len(replays) == 11 and set(replays) == set(REQUIRED_REAL_SYMBOLS)
    for symbol, replay in replays.items():
        assert replay["passed"] and replay["tol"] == replay["max_abs_diff"] == 0.0
        assert replay["nan_mask_identical"] and not replay["failed_cuts"]
        assert replay["n_real_bars"] > 30 and replay["orats_rows"] > 0
        assert all(c["passed"] and c["perturbed_future_checked"] for c in replay["checks"])
        assert all(n > 0 for n in replay["finite_values_by_feature"].values())
    for symbol in ("SIVB", "TWTR", "ATVI"):
        assert replays[symbol]["is_delisted"] is True
    data = JointInput(inventory.series["NVDA"], inventory.series["SPY"], inventory.iv30["NVDA"])
    before = deepcopy(data)
    compute_baselines(data)
    perturb_joint_future(data, len(data) // 2)
    assert data == before


def test_plus_one_bar_leak_canary_fails_deterministically(inventory):
    data = JointInput(inventory.series["AAPL"], inventory.series["SPY"], inventory.iv30["AAPL"])

    def leak(value):
        causal = compute_baselines(value)
        out = causal.copy()
        out[:-1] = causal[1:]
        out[-1] = math.nan
        return out

    first = causal_replay_and_truncation_test(leak, data, [100, 400, len(data) - 1], tol=0.0,
                                              perturb_future_fn=perturb_joint_future)
    second = causal_replay_and_truncation_test(leak, data, [100, 400, len(data) - 1], tol=0.0,
                                               perturb_future_fn=perturb_joint_future)
    assert first == second
    assert not first.passed and first.failed_cuts == (100, 400, len(data) - 1)
    assert first.max_abs_diff > 0.0


def test_deterministic_reproducibility_and_strict_json_on_disk_report(tmp_path):
    first = run_foundation(report_dir=tmp_path / "first")
    second = run_foundation(report_dir=tmp_path / "second")
    assert first["report_sha256"] == second["report_sha256"]
    for extension in ("json", "md"):
        a = (tmp_path / "first" / f"{REPORT_STEM}.{extension}").read_bytes()
        b = (tmp_path / "second" / f"{REPORT_STEM}.{extension}").read_bytes()
        assert a == b
        assert hashlib.sha256(a).digest() == hashlib.sha256(b).digest()
    disk = strict_loads((PACKAGE_ROOT / "reports" / f"{REPORT_STEM}.json").read_text())
    assert disk["report_sha256"] == first["report_sha256"]
    verify_artifacts(load_manifest(), disk)
    assert disk["strict_json_allow_nan"] is False
    assert disk["experiment_registry"]["is_holdout_consumed"] is False
    assert_no_secrets(disk)
    for bad in ({"api_key": "fake-test-credential"}, {"message": "Bearer test-only-sensitive-value"}):
        with pytest.raises(ValueError, match="SECRET"):
            assert_no_secrets(bad)
    with pytest.raises(ValueError):
        strict_dumps({"invalid": math.nan})
    altered = deepcopy(disk)
    altered["joint_max_abs_diff"] = 1.0
    with pytest.raises(ManifestValidationError, match="REPORT_SHA256"):
        verify_artifacts(load_manifest(), altered)


def _decimal_baseline_reference(series, index):
    """Independent closed-form Wilder weights and batch Decimal moments."""
    with localcontext() as context:
        context.prec = 55
        d = lambda value: Decimal(str(value))
        bars = series.bars
        true_ranges = [max(d(b["high"]) - d(b["low"]),
                           abs(d(b["high"]) - d(bars[i - 1]["close"])) if i else Decimal(0),
                           abs(d(b["low"]) - d(bars[i - 1]["close"])) if i else Decimal(0))
                       for i, b in enumerate(bars[:index + 1])]
        atr = math.nan
        if index >= 13:
            q = Decimal(13) / 14
            # Unroll every recurrence: the initial seed and all later TR weights.
            seed = sum(true_ranges[:14]) / 14
            atr = float(seed * q ** (index - 13) + sum(
                true_ranges[j] * q ** (index - j) / 14 for j in range(14, index + 1)))
        rv = []
        for w in (5, 10, 20):
            rv.append(float((sum((d(bars[j]["close"]) / d(bars[j - 1]["close"])).ln() ** 2
                                 for j in range(index - w + 1, index + 1)) / w).sqrt()) if index >= w else math.nan)
        year = date.fromisoformat(series.trade_dates[index]).year
        same_year = [j for j in range(index + 1) if date.fromisoformat(series.trade_dates[j]).year == year]
        weights = [d(bars[j]["volume"]) for j in same_year]
        ytd = math.nan
        if year != date.fromisoformat(series.trade_dates[0]).year and sum(weights) > 0:
            ytd = float(sum((d(bars[j]["high"]) + d(bars[j]["low"]) + d(bars[j]["close"]))
                            / 3 * weight for j, weight in zip(same_year, weights, strict=True)) / sum(weights))
        return [atr, *rv, ytd]


def test_baselines_against_independent_decimal_closed_form_real_symbols(inventory):
    for symbol in REQUIRED_REAL_SYMBOLS:
        series = inventory.series[symbol]
        actual = compute_baselines(JointInput(series, inventory.series["SPY"], inventory.iv30[symbol]))
        for index in (0, 13, 14, 20, 31, len(series.bars) // 2, len(series.bars) - 1):
            expected = _decimal_baseline_reference(series, index)
            np.testing.assert_allclose(actual[index, :5], expected, atol=1e-9, rtol=0.0, equal_nan=True)


def test_ytd_calendar_resets_zero_volume_and_asof_no_future_fallback(inventory):
    dates = ("2020-12-31", "2021-01-04", "2021-01-05", "2021-01-06", "2022-01-03", "2022-01-04")
    volumes = (99, 0, 2, 0, 0, 3)
    bars = tuple({"time": int(datetime.fromisoformat(td).replace(tzinfo=timezone.utc).timestamp()),
                  "open": 10.0 + i, "high": 12.0 + i, "low": 9.0 + i,
                  "close": 11.0 + i, "volume": float(v)}
                 for i, (td, v) in enumerate(zip(dates, volumes, strict=True)))
    result = avwap_ytd(bars, dates)
    np.testing.assert_allclose(result, [math.nan, math.nan, 38 / 3, 38 / 3, math.nan, 47 / 3], rtol=0, atol=1e-9, equal_nan=True)
    assert np.isnan(atr14(bars)).all()
    assert np.isnan(rv_cc(bars, 20)).all()
    with pytest.raises(ValueError):
        atr14(({**bars[0], "time": bars[0]["time"] * 1000},))
    with pytest.raises(ValueError):
        rv_cc(bars, 6)
    series = inventory.series["AAPL"]
    data = JointInput(series, inventory.series["SPY"], inventory.iv30["AAPL"])
    now = series.available_utc[400]
    late = tuple({**r, "available_utc": now + 1} for r in data.orats[:1])
    missing = compute_baselines(replace(data, orats=late))
    assert math.isnan(missing[400, 6])
    zero_iv = ({"trade_date": series.trade_dates[0], "available_utc": series.available_utc[0], "iv30": math.nan},)
    assert np.isnan(compute_baselines(replace(data, orats=zero_iv))[:, 6]).all()
    expected = compute_baselines(data)
    spy_times = list(data.spy.available_utc)
    for i in (0, 400, len(series.bars) - 1):
        eligible = [j for j, ts in enumerate(spy_times) if ts <= series.available_utc[i]]
        assert expected[i, 5] == data.spy.bars[eligible[-1]]["close"]
        eligible_iv = [r for r in data.orats if r["available_utc"] <= series.available_utc[i]]
        want = eligible_iv[-1]["iv30"] if eligible_iv else math.nan
        assert expected[i, 6] == want or (math.isnan(expected[i, 6]) and math.isnan(want))
