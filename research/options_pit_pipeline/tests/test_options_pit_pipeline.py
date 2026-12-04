"""Offline real-data integration tests plus adversarial mutations of those real records."""
from __future__ import annotations

import hashlib
import json
import math
import socket
from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
import polars as pl
import pytest

from options_pit_pipeline import readers
from options_pit_pipeline.audit import (canonical_json, coverage, hash_manifest,
    inspect_float_quarantine, inventory_appendix, json_safe, logical_frame_sha256,
    render_report, sha256_file, verify_outputs)
from options_pit_pipeline.builder import (WHAM_NUMERIC_PATHS, checked_output_path,
    extract_wham, materialize, prepare_frame)
from options_pit_pipeline.contracts import (DATASETS, ET, MAX_PIT_DATE, PACKAGE_ROOT,
    HoldoutBarrierBreachError, assert_barrier, next_session, normalize_temporal, session_close)
from options_pit_pipeline.run_pipeline import build_pipeline


@pytest.fixture(scope="session")
def reference():
    return json.loads((PACKAGE_ROOT / "fixtures/options_pit_reference.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="session")
def data_root():
    return readers.resolve_data_root()


@pytest.fixture(scope="session")
def admitted(data_root):
    return {name: readers.read_dataset(data_root, name) for name in DATASETS}


@pytest.fixture(scope="session")
def frames(admitted):
    return {name: prepare_frame(result.frame, name) for name, result in admitted.items()}


@pytest.fixture(scope="session")
def pipeline_tmp_root():
    # Module-local scratch scope, independent of pytest's selected rootdir.
    parent = PACKAGE_ROOT / "out" / "test-tmp"
    parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="options-pit-", dir=parent) as folder:
        yield Path(folder)


@pytest.fixture
def tmp_path(pipeline_tmp_root):
    with TemporaryDirectory(prefix="case-", dir=pipeline_tmp_root) as folder:
        yield Path(folder)


@pytest.fixture(scope="session")
def built(data_root, pipeline_tmp_root):
    root = pipeline_tmp_root / "full"
    report = build_pipeline(data_root, out_dir=root / "out", reports_dir=root / "reports")
    return root, report


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("NETWORK_FORBIDDEN")
    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket, "create_connection", forbidden)


@pytest.mark.parametrize("dataset", DATASETS)
def test_readers_and_typed_columns_match_independent_pyarrow_reference(dataset, reference, data_root, admitted, frames):
    expected = reference["datasets"][dataset]
    result = admitted[dataset]
    assert result.stats["rows_read"] == expected["counts"]["read"]
    assert result.stats["holdout_rows_excluded"] == expected["counts"]["holdout_excluded"]
    assert result.frame.height == expected["counts"]["pre_cutoff"]
    assert result.stats["files"] == expected["file_count"]
    assert result.frame.filter(~pl.col("is_quality_eligible")).height == expected["counts"]["quality_ineligible"]
    frame = frames[dataset]
    for expected_row in expected["cases"]:
        row = frame.filter((pl.col("symbol") == expected_row["symbol"]) & (pl.col("source_trade_date") == date.fromisoformat(expected_row["source_trade_date"]))).row(0, named=True)
        for name, value in expected_row.items():
            actual = row[name]
            if isinstance(actual, (date, datetime)):
                actual = actual.isoformat()
            if value is None:
                assert actual is None or (isinstance(actual, float) and math.isnan(actual)), name
            elif isinstance(value, float):
                assert actual == pytest.approx(value, abs=1e-9, rel=0), name
            else:
                assert actual == value, name
    wrapper = getattr(readers, f"read_{dataset}_pit")
    assert wrapper(data_root, symbols=("SPY", "QQQ")).frame.equals(
        result.frame.filter(pl.col("symbol").is_in(["SPY", "QQQ"]))
    )


def test_calendar_matches_observed_spy_sessions_and_boundary(reference):
    for source, following in reference["next_session_reference"].items():
        assert str(next_session(date.fromisoformat(source))) == following
    assert next_session(date(2025, 1, 8)) == date(2025, 1, 10)
    assert session_close(date(2023, 7, 3)).hour == 13
    assert session_close(date(2026, 3, 6)).utcoffset().total_seconds() == -5 * 3600
    assert session_close(date(2026, 3, 9)).utcoffset().total_seconds() == -4 * 3600
    with pytest.raises(ValueError, match="OUT_OF_COVERAGE"):
        next_session(date(2019, 12, 31))
    with pytest.raises(ValueError, match="NOT_A_US_SESSION"):
        session_close(date(2026, 5, 25))


def test_holdout_barrier_zero_rows_across_all_parquet_and_duckdb_views(built):
    root, report = built
    check = verify_outputs(root / "out")
    assert check == report["validation"]
    assert check["forbidden_date_rows"] == 0
    assert len(check["tables"]) == len(check["views"]) == 6
    for p in (root / "out/parquet").rglob("*.parquet"):
        df = pl.read_parquet(p)
        for name in ["source_trade_date", "available_trade_date", "effective_trade_date"]:
            assert df.filter(pl.col(name) > MAX_PIT_DATE).is_empty()


@pytest.mark.parametrize("column", ["source_trade_date", "available_trade_date", "effective_trade_date"])
def test_holdout_breach_injection_raises_deterministically(column, frames, tmp_path):
    injected = frames["ohlcv"].head(1).with_columns(pl.lit(date(2026, 5, 28)).alias(column))
    for _ in range(2):
        with pytest.raises(HoldoutBarrierBreachError, match=column):
            assert_barrier(injected)
    mutated = dict(frames, ohlcv=injected)
    with pytest.raises(HoldoutBarrierBreachError):
        materialize(mutated, tmp_path / "rejected")
    assert not (tmp_path / "rejected").exists()


def test_strict_readers_reject_holdout_before_values(data_root):
    for dataset in DATASETS:
        with pytest.raises(HoldoutBarrierBreachError):
            readers.read_dataset(data_root, dataset, strict=True)


def test_cutoff_eod_retained_without_emitting_next_holdout_session(frames, built):
    for name in ("ohlcv", *DATASETS[2:]):
        edge = frames[name].filter(pl.col("source_trade_date") == MAX_PIT_DATE)
        assert edge.height > 0 if name != "orats_gex_opex" else edge.height == 0
        assert edge["effective_trade_date"].null_count() == edge.height
        assert edge.filter(pl.col("availability_status") != "NEXT_SESSION_BEYOND_PIT_CUTOFF").is_empty()
    root, _ = built
    with duckdb.connect(str(root / "out/pit_catalog.duckdb"), read_only=True) as con:
        rows = con.execute("SELECT symbol,orats_cores_iv_30d_dec_t_eod,orats_cores_source_trade_date_t_lag1,orats_wham_wham_timing_bucket_t_eod FROM v_pit_spy_qqq_panel WHERE trade_date=DATE '2026-05-27' ORDER BY symbol").fetchall()
        assert len(rows) == 2
        assert all(iv is not None and lag == date(2026, 5, 26) and wham == "NEAR_CLOSE" for _, iv, lag, wham in rows)
        assert con.execute("SELECT count(*) FROM v_pit_spy_qqq_panel WHERE trade_date=DATE '2026-05-28'").fetchone()[0] == 0


def test_float_quarantine_enforced(data_root, frames, built, tmp_path):
    quarantine = inspect_float_quarantine(data_root)
    assert quarantine["rows"] == quarantine["non_pit_rows"] == 83
    assert quarantine["pit_eligible"] is False
    assert quarantine["materialized"] is False
    assert built[1]["float_quarantine"] == quarantine
    for frame in frames.values():
        assert "free_float" not in frame.columns and "is_point_in_time" not in frame.columns
    contaminated = frames["ohlcv"].with_columns(pl.lit(False).alias("is_point_in_time"))
    with pytest.raises(ValueError, match="FLOAT_NON_PIT"):
        materialize(dict(frames, ohlcv=contaminated), tmp_path / "float-rejected")


def test_no_duplicate_primary_keys_and_monotonic_dates(frames, tmp_path):
    for frame in frames.values():
        assert frame.height == frame.unique(subset=["symbol", "source_trade_date"]).height
        assert frame.equals(frame.sort(["symbol", "source_trade_date"]))
    frame = frames["ohlcv"]
    with pytest.raises(ValueError, match="DUPLICATE_PRIMARY_KEY"):
        materialize(dict(frames, ohlcv=pl.concat([frame, frame.head(1)])), tmp_path / "duplicate")
    with pytest.raises(ValueError, match="UNSORTED_DATASET"):
        materialize(dict(frames, ohlcv=frame.reverse()), tmp_path / "unsorted")


def test_orats_spot_never_overwrites_ohlcv(frames, built):
    root, _ = built
    assert "orats_spot_stock_price" in frames["orats_summaries"].columns
    assert "orats_spot_wham" in frames["orats_wham"].columns
    assert not any(c.startswith("orats_spot_") for c in frames["ohlcv"].columns)
    with duckdb.connect(str(root / "out/pit_catalog.duckdb"), read_only=True) as con:
        actual = con.execute("SELECT symbol,trade_date,open,close_t_eod,volume_t_eod FROM v_pit_spy_qqq_panel ORDER BY symbol,trade_date").fetchall()
    expected = frames["ohlcv"].filter(pl.col("symbol").is_in(["SPY", "QQQ"])).select("symbol", "trade_date", "open", "close", "volume").rows()
    assert actual == expected


def test_wham_typed_mixed_timing_and_no_nextsession_availability(frames, admitted, reference):
    frame = frames["orats_wham"]
    assert frame.schema["wham_quote_ts_et"] == pl.Datetime("us", "America/New_York")
    assert frame.schema["hv_as_of"] == pl.Date
    assert frame.filter((pl.col("symbol") == "SPY") & (pl.col("wham_timing_bucket") == "MORNING_0933")).height == 82
    assert frame.filter((pl.col("symbol") == "QQQ") & (pl.col("wham_timing_bucket") == "MORNING_0933")).height == 0
    assert "payload_json" not in frame.columns and "nextSession_date" not in frame.columns
    assert all(frame.schema["orats_spot_wham" if path == "spot" else path.replace(".", "_")] == pl.Float64 for path in WHAM_NUMERIC_PATHS)
    raw = admitted["orats_wham"].frame.head(1)
    payload = json.loads(raw["payload_json"][0])
    payload["nextSession"]["date"] = "2099-01-01"
    changed = raw.with_columns(pl.lit(json.dumps(payload)).alias("payload_json"))
    assert extract_wham(raw).equals(extract_wham(changed))
    payload["quoteDate"] = "2026-05-28T13:34:00Z"
    rejected = extract_wham(raw.with_columns(pl.lit(json.dumps(payload)).alias("payload_json")))
    assert not rejected["is_quality_eligible"][0]


def test_gex_quality_separate_from_holdout(frames, built):
    frame = frames["orats_gex_opex"]
    unsupported = frame.filter(pl.col("coverage_status") == "UNSUPPORTED_COVERAGE")
    missing = frame.filter(pl.col("gex_unit_status") == "RAW_GAMMA_OI_ONLY_NO_MASSIVE_SPOT")
    assert unsupported.height == 38 and missing.height == 9
    assert unsupported.filter(pl.col("is_quality_eligible")).is_empty()
    assert missing.filter(pl.col("is_quality_eligible")).is_empty()
    assert frame.filter(~pl.col("is_quality_eligible")).height == 47
    stats = built[1]["datasets"]["orats_gex_opex"]["stats"]
    assert stats["holdout_rows_excluded"] == 276
    assert stats["quality_rows_excluded_from_views"] == 47
    assert built[1]["validation"]["catalog_row_counts"]["v_pit_orats_gex_opex"] == 3283


def test_spy_qqq_panel_causal_lag_no_lookahead(frames, tmp_path):
    selected = {n: f.filter(pl.col("symbol").is_in(["SPY", "QQQ"])) for n, f in frames.items()}
    materialize(selected, tmp_path / "baseline")
    cuts = [date(2023, 1, 19), date(2026, 5, 14), date(2026, 5, 26)]
    with duckdb.connect(str(tmp_path / "baseline/pit_catalog.duckdb"), read_only=True) as con:
        baseline = con.execute("SELECT * FROM v_pit_spy_qqq_panel ORDER BY symbol,trade_date").fetch_arrow_table()
    for index, cut in enumerate(cuts):
        changed = {}
        truncated = {}
        for name, frame in selected.items():
            expressions = [pl.when(pl.col("source_trade_date") > cut).then(pl.col(c) * -7.0 + 123.0).otherwise(pl.col(c)).alias(c)
                           for c, t in frame.schema.items() if t.is_float()]
            changed[name] = frame.with_columns(expressions)
            truncated[name] = frame.filter(pl.col("source_trade_date") <= cut)
        for variant, tables in [("perturbed", changed), ("truncated", truncated)]:
            directory = tmp_path / f"{variant}-{index}"
            materialize(tables, directory)
            with duckdb.connect(str(directory / "pit_catalog.duckdb"), read_only=True) as con:
                actual = con.execute("SELECT * FROM v_pit_spy_qqq_panel WHERE trade_date <= ? ORDER BY symbol,trade_date", [cut]).fetch_arrow_table()
            expected = pl.from_arrow(baseline).filter(pl.col("trade_date") <= cut)
            actual = pl.from_arrow(actual)
            assert actual.equals(expected)  # Exact equality, including masks and all non-numeric metadata.
            for column, dtype in expected.schema.items():
                if dtype.is_float():
                    delta = (actual[column] - expected[column]).drop_nulls().drop_nans()
                    assert delta.is_empty() or delta.abs().max() == 0.0


def test_sparse_gex_wham_gaps_are_not_forward_filled(built):
    root, _ = built
    with duckdb.connect(str(root / "out/pit_catalog.duckdb"), read_only=True) as con:
        for dataset in ["orats_gex_opex", "orats_wham"]:
            missing, filled = con.execute(f'''SELECT count(*),count(p.{dataset}_source_trade_date_t_lag1)
                FROM v_pit_spy_qqq_panel p WHERE NOT EXISTS
                (SELECT 1 FROM v_pit_{dataset} s WHERE s.symbol=p.symbol AND s.effective_trade_date=p.trade_date)''').fetchone()
            assert missing > 0 and filled == 0


def test_deterministic_build_and_strict_json_report(data_root, tmp_path, reference):
    first = build_pipeline(data_root, out_dir=tmp_path / "one", reports_dir=tmp_path / "r1", symbols=("SPY", "QQQ"), include_inventory=False)
    second = build_pipeline(data_root, out_dir=tmp_path / "two", reports_dir=tmp_path / "r2", symbols=("SPY", "QQQ"), include_inventory=False)
    assert first == second
    for field in ["logical_data_sha256", "parquet_manifest_sha256", "input_snapshot_sha256", "report_sha256"]:
        assert first[field] == second[field]
    text = (tmp_path / "r1/options_pit_audit_report.json").read_text(encoding="utf-8")
    payload = json.loads(text, parse_constant=lambda s: pytest.fail(f"Forbidden JSON constant {s}"))
    declared = payload.pop("report_sha256")
    assert hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest() == declared
    for secret in ["api_key=", "Authorization: Bearer", "ORATS_API_KEY", "MASSIVE_API_KEY"]:
        assert secret not in text
    assert json_safe(float("nan")) is None
    assert canonical_json(reference["canonical_probe"]["payload"]) == reference["canonical_probe"]["encoded"]
    assert logical_frame_sha256(pl.DataFrame({"x": [None]}, schema={"x": pl.Float64})) != logical_frame_sha256(pl.DataFrame({"x": [float("nan")]}))


def test_inventory_schemas_counts_and_report_rendering(built, data_root, reference):
    root, report = built
    appendix = report["track_1b_inventory"]
    assert set(appendix) == {"massive_oi", "massive_unusual", "reconciled_oi", "rth_5m", "rth_15m", "rth_65m"}
    for entry in appendix.values():
        assert entry["file_count"] == 56 and not entry["materialized"]
        assert len(entry["schema_variants"]) == 1
        assert entry["max_source_trade_date"] <= "2026-05-27"
        assert entry["rows_at_or_before_cutoff"] > 0
    arrow_to_polars = {"string": "String", "large_string": "String", "double": "Float64", "int64": "Int64", "int32": "Int32", "bool": "Boolean"}
    for name, expected in reference["track_1b_inventory"].items():
        actual = appendix[name]
        assert actual["file_count"] == expected["file_count"]
        assert actual["rows_at_or_before_cutoff"] == expected["pre_cutoff"]
        assert actual["holdout_rows_excluded"] == expected["holdout_excluded"]
        assert actual["schema_variants"][0]["columns"] == {c: arrow_to_polars[t] for c, t in expected["arrow_schema"].items()}
    assert appendix["massive_oi"]["rows_at_or_before_cutoff"] == 45729
    assert appendix["massive_oi"]["holdout_rows_excluded"] == 5670
    assert appendix["massive_unusual"]["rows_at_or_before_cutoff"] == 3460
    assert report["governance"]["universe_selection_mode"] == "RETROSPECTIVE_QUOTA"
    assert all(len(entry["coverage"]) == 56 for entry in report["datasets"].values())
    assert render_report(report) == (root / "reports/options_pit_audit_report.md").read_text(encoding="utf-8")
    coverage_rows = coverage(readers.read_ohlcv_pit(data_root, symbols=("SPY",)).frame)
    assert coverage_rows[0]["rows"] == 1346
    assert coverage_rows[0]["next_session_beyond_cutoff_rows"] == 1


def test_input_seals_match_independent_reference(built, data_root, reference):
    inputs = built[1]["input_files_sha256"]
    assert all(inputs[name] == value for name, value in reference["source_files_sha256"].items())
    digest, hashes = hash_manifest({name: data_root / name for name in reference["source_files_sha256"]})
    assert digest == reference["source_manifest_sha256"]
    assert sha256_file(data_root / "canonical/rth_1D/SPY.parquet") == hashes["canonical/rth_1D/SPY.parquet"]


def test_configurable_data_root_and_output_scope(data_root, tmp_path, monkeypatch):
    monkeypatch.setenv("OPTIONS_PIT_DATA_ROOT", str(data_root))
    assert readers.resolve_data_root() == data_root
    assert readers.resolve_data_root(data_root) == data_root
    with pytest.raises(FileNotFoundError):
        readers.resolve_data_root(tmp_path / "absent")
    with pytest.raises(ValueError, match="strictly inside"):
        checked_output_path(PACKAGE_ROOT.parent / "forbidden")
    assert checked_output_path(tmp_path) == tmp_path.resolve()


def test_readers_do_not_mutate_inputs_and_reject_duplicate_real_rows(data_root, tmp_path):
    source = pl.read_parquet(data_root / "canonical/rth_1D/SPY.parquet").filter(pl.col("trade_date") <= "2026-05-27")
    copy = source.clone()
    normalized = normalize_temporal(source, "ohlcv")
    assert source.equals(copy) and "symbol" not in source.columns
    assert normalized["symbol"].unique().to_list() == ["SPY"]
    folder = tmp_path / "canonical/rth_1D"
    folder.mkdir(parents=True)
    pl.concat([source, source.head(1)]).write_parquet(folder / "SPY.parquet")
    with pytest.raises(ValueError, match="DUPLICATE_PRIMARY_KEY"):
        readers.read_ohlcv_pit(tmp_path)


def test_temporal_null_requires_explicit_cutoff_state(frames):
    before_cutoff = frames["ohlcv"].head(1).with_columns(pl.lit(None, dtype=pl.Date).alias("effective_trade_date"))
    with pytest.raises(ValueError, match="INVALID_TEMPORAL_AVAILABILITY"):
        assert_barrier(before_cutoff)
    edge = frames["ohlcv"].filter(pl.col("source_trade_date") == MAX_PIT_DATE).head(1)
    assert_barrier(edge)
    with pytest.raises(ValueError, match="INVALID_TEMPORAL_AVAILABILITY"):
        assert_barrier(edge.with_columns(pl.lit("AVAILABLE").alias("availability_status")))


def test_wham_invalid_payloads_and_future_hv_are_flagged(admitted):
    original = admitted["orats_wham"].frame.head(1)
    for payload in ["null", "{", '{"quoteDate": "not-a-timestamp"}']:
        frame = extract_wham(original.with_columns(pl.lit(payload).alias("payload_json")))
        assert not frame["is_quality_eligible"][0]
        assert frame["wham_quality_reason"][0] != "OK"
    payload = json.loads(original["payload_json"][0])
    payload["hv"]["asOf"] = "2099-01-01"
    payload["iv"]["d1"] = "invalid"
    frame = extract_wham(original.with_columns(pl.lit(json.dumps(payload)).alias("payload_json")))
    assert not frame["is_quality_eligible"][0]
    assert frame["hv_as_of"][0] is None and frame["iv_d1"][0] is None
    assert "FUTURE_HV_AS_OF" in frame["wham_quality_reason"][0]


def test_missing_ohlcv_never_uses_orats_or_a_price_fallback(data_root, tmp_path):
    row = pl.read_parquet(data_root / "canonical/rth_1D/SPY.parquet").head(1)
    directory = tmp_path / "canonical/rth_1D"
    directory.mkdir(parents=True)
    row.with_columns(pl.lit(None, dtype=pl.Float64).alias("c")).write_parquet(directory / "SPY.parquet")
    with pytest.raises(ValueError, match="INVALID_CANONICAL_OHLCV"):
        readers.read_ohlcv_pit(tmp_path)
