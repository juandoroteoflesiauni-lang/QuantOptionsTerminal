"""Independent variance reference and adversarial PIT checks for Track 1B."""
from __future__ import annotations

import hashlib
import json
from datetime import date, datetime, timezone
from decimal import Decimal, localcontext
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
import polars as pl
import pyarrow.parquet as pq
import pytest

from options_pit_pipeline.audit import canonical_json, sha256_file
from options_pit_pipeline.contracts import MAX_PIT_DATE, HoldoutBarrierBreachError
from options_pit_pipeline.intraday_flow_builders import (
    CUTOFF_UTC_S, DATASETS, META_START, RTH, daily_realized_variance, prepare_rth,
    prepare_unusual, read_admitted, session_dimensions, split_dimensions, validate_frame,
)
from options_pit_pipeline.readers import read_splits_pit, resolve_data_root
from options_pit_pipeline.run_intraday_flow_pipeline import (
    CATALOG, PANEL, REPORT, TEST_ROOT, _create_views, build_intraday_flow_pipeline,
)

SYMBOLS = ("SPY", "QQQ", "META", "NVDA")
TOLERANCE = 1e-9


@pytest.fixture(scope="session")
def data_root():
    return resolve_data_root()


@pytest.fixture(scope="session")
def scratch():
    # Keep the test output guard independent of invocation cwd and pytest rootdir.
    TEST_ROOT.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="track-1b-tests-", dir=TEST_ROOT) as folder:
        yield Path(folder)


@pytest.fixture
def tmp_path(scratch):
    with TemporaryDirectory(prefix="case-", dir=scratch) as folder:
        yield Path(folder)


@pytest.fixture(scope="session")
def built(data_root, scratch):
    out = scratch / "full"
    reports = scratch / "reports"
    result = build_intraday_flow_pipeline(data_root, out_dir=out, reports_dir=reports, symbols=SYMBOLS)
    return out, reports, result


def _frame(built, dataset):
    return pl.read_parquet(built[0] / "parquet" / f"{dataset}.parquet")


def _epoch(year, month, day, hour, minute=0):
    return int(datetime(year, month, day, hour, minute, tzinfo=timezone.utc).timestamp())


def _reference_variance(data_root, symbol, today, previous, split_ratio):
    """Compute independent reference values from raw PyArrow prices in Decimal."""
    names = ["bucket_id", "trade_date", "o", "c"]
    source = data_root / "canonical/rth_5m" / f"{symbol}.parquet"
    current = pq.read_table(source, columns=names, filters=[("trade_date", "=", today.isoformat())])
    prior = pq.read_table(source, columns=names, filters=[("trade_date", "=", previous.isoformat())])
    current_rows = sorted(current.to_pylist(), key=lambda row: row["bucket_id"])
    last_prior = max(prior.to_pylist(), key=lambda row: row["bucket_id"])
    with localcontext() as context:
        context.prec = 48
        to_decimal = lambda value: Decimal(str(value))
        prices = [to_decimal(current_rows[0]["o"])]
        prices.extend(to_decimal(row["c"]) for row in current_rows)
        changes = [right.ln() - left.ln() for left, right in zip(prices, prices[1:])]
        rv = sum(change * change for change in changes)
        pairs = [abs(left) * abs(right) for left, right in zip(changes, changes[1:])]
        pi = Decimal("3.14159265358979323846264338327950288419716939937510")
        bv = (sum(pairs) / len(pairs)) * len(changes) * pi / 2
        gap = (prices[0].ln() + Decimal(split_ratio).ln() - to_decimal(last_prior["c"]).ln()) ** 2
        return {
            "rv_5m_intraday": float(rv), "bv_5m": float(bv), "r_overnight_sq": float(gap),
            "rv_5m_total": float(rv + gap), "jump_5m": float(max(rv - bv, Decimal(0))),
        }


def test_holdout_and_null_contract_in_every_parquet_table_and_view(built):
    out, reports, report = built
    assert CUTOFF_UTC_S == _epoch(2026, 5, 27, 20)
    assert set(path.name for path in (out / "parquet").glob("*.parquet")) == {f"{name}.parquet" for name in DATASETS}
    assert report["validation"]["holdout_rows_admitted"] == report["validation"]["after_cutoff_utc_rows_admitted"] == 0
    assert report["governance"] | {
        "phase": "EXPLORATORY", "owner_engine": "DR-1", "governance_decision": "BLOCKED_EXPLORATORY",
        "implement_authorized": False, "used_sealed_holdout": False, "is_holdout_consumed": False,
    } == report["governance"]
    with duckdb.connect(str(out / CATALOG), read_only=True) as con:
        for relation in report["validation"]["catalog_rows"]:
            fields = con.execute(f'DESCRIBE "{relation}"').fetchall()
            for col, dtype, *_ in fields:
                event_limit = None
                if dtype == "DATE":
                    event_limit = f"DATE '{MAX_PIT_DATE}'"
                if col == "time" or col.endswith("_utc_s"):
                    event_limit = str(CUTOFF_UTC_S)
                if event_limit:
                    assert con.execute(f'SELECT count(*) FROM "{relation}" WHERE "{col}" > {event_limit}').fetchone() == (0,)
                if dtype == "DOUBLE":
                    assert con.execute(f'SELECT count(*) FROM "{relation}" WHERE NOT isfinite("{col}")').fetchone() == (0,)
        for name in DATASETS:
            frame = _frame(built, name)
            for col, dtype in frame.schema.items():
                if dtype == pl.Date:
                    assert not (frame[col] > MAX_PIT_DATE).any()
                if col == "time" or col.endswith("_utc_s"):
                    assert not (frame[col] > CUTOFF_UTC_S).any()
                if dtype.is_float():
                    assert not (~frame[col].is_finite()).any()
    def invalid_constant(value):
        pytest.fail(f"Nonfinite JSON token {value}")
    record = json.loads((reports / f"{REPORT}.json").read_text(encoding="utf-8"), parse_constant=invalid_constant)
    seal = record.pop("report_sha256")
    assert hashlib.sha256(canonical_json(record).encode()).hexdigest() == seal == report["report_sha256"]
    assert report["float_quarantine"]["rows"] == report["float_quarantine"]["non_pit_rows"] == 83
    assert report["float_quarantine"]["materialized"] is False


@pytest.mark.parametrize("column,value", [
    ("source_trade_date", date(2026, 5, 28)),
    ("effective_trade_date", date(2026, 5, 28)),
    ("bar_end_utc_s", _epoch(2026, 5, 27, 20) + 1),
])
def test_injected_holdout_at_output_boundary_is_rejected(built, column, value):
    f = _frame(built, "rth_5m").head(1).with_columns(pl.lit(value).alias(column))
    with pytest.raises(HoldoutBarrierBreachError):
        validate_frame(f, "rth_5m")


def test_source_holdout_and_post_cutoff_availability_are_counted_separately(data_root):
    result = read_admitted(data_root, "massive_unusual")
    stats = result.stats
    assert stats["holdout_rows_excluded"] == 372
    assert stats["availability_after_cutoff_excluded"] == 2
    assert stats["availability_intraday"] == 0
    assert stats["availability_same_day_post_close"] == 1976
    assert stats["availability_later_date"] == 1484
    assert result.frame.height == 3458
    assert not result.frame.filter(pl.col("trade_date") == MAX_PIT_DATE).height
    for symbol in ("BMA", "SNOW"):
        source_rows = pq.read_table(
            data_root / "derivatives/massive_unusual" / f"{symbol}.parquet",
            columns=["available_at_utc_s"], filters=[("trade_date", "=", "2026-05-27")],
        )
        assert source_rows["available_at_utc_s"].to_pylist() == [_epoch(2026, 5, 28, 0)]


def test_oi_is_exact_next_open_and_sparse_with_cutoff_eod_retained(built):
    out = built[0]
    with duckdb.connect(str(out / CATALOG), read_only=True) as con:
        for dataset in ("massive_oi", "reconciled_oi"):
            ending = con.execute(f"""
                SELECT effective_trade_date, effective_at_utc_s, availability_status
                FROM {dataset} WHERE symbol='SPY' AND source_trade_date=DATE '2026-05-27'
            """).fetchone()
            assert ending == (None, None, "NEXT_SESSION_BEYOND_PIT_CUTOFF")
            assert con.execute(f"""
                SELECT count(*) FROM v_pit_{dataset}
                WHERE symbol='SPY' AND source_trade_date=DATE '2026-05-27'
            """).fetchone() == (0,)
            # Thanksgiving is closed, then the Friday half session opens normally at 09:30 ET.
            assert con.execute(f"""
                SELECT effective_trade_date, effective_at_utc_s, availability_timing
                FROM v_pit_{dataset} WHERE symbol='SPY' AND source_trade_date=DATE '2025-11-26'
            """).fetchone() == (date(2025, 11, 28), _epoch(2025, 11, 28, 14, 30), "NEXT_SESSION_OPEN")
        assert con.execute(f"""
            SELECT massive_oi_at_open IS NULL, reconciled_oi_at_open IS NOT NULL
            FROM {PANEL} WHERE symbol='SPY' AND trade_date=DATE '2022-08-31'
        """).fetchone() == (True, True)
        assert con.execute(f"""
            SELECT count(*) FROM {PANEL} AS p
            LEFT JOIN v_pit_massive_oi AS m ON m.symbol = p.symbol AND m.effective_trade_date = p.trade_date
            LEFT JOIN v_pit_reconciled_oi AS r ON r.symbol = p.symbol AND r.effective_trade_date = p.trade_date
            WHERE (p.massive_oi_at_open IS NULL) <> (m.symbol IS NULL)
               OR (p.reconciled_oi_at_open IS NULL) <> (r.symbol IS NULL)
        """).fetchone() == (0,)
        assert con.execute(
            "SELECT massive_total_oi_raw FROM reconciled_oi WHERE symbol='SPY' AND source_trade_date = DATE '2022-08-31'"
        ).fetchone() == (None,)


def test_delayed_unusual_never_appears_early_in_panel_including_early_close(built, data_root):
    source = read_admitted(data_root, "massive_unusual", ("SPY",)).frame.head(1)
    dates_and_seconds = [
        (date(2025, 11, 26), _epoch(2025, 11, 28, 17)),  # Late on next session, noon ET.
        (date(2025, 11, 28), _epoch(2025, 11, 28, 22)),  # Half-day extended close at 17:00 ET.
        (date(2025, 12, 23), _epoch(2025, 12, 24, 18, 1)),  # One minute after half-day RTH.
        (date(2025, 12, 24), _epoch(2025, 12, 24, 18)),  # Exactly at the half-day RTH close.
    ]
    raw = pl.concat(source.with_columns(
        pl.lit(day).alias("trade_date"), pl.lit(stamp).alias("available_at_utc_s"),
        pl.lit(None, dtype=pl.Int64).alias("first_shock_ts_utc_s"),
        pl.lit(float("nan")).alias("net_directional_premium"),
    ) for day, stamp in dates_and_seconds)
    events = prepare_unusual(raw)
    assert events["net_directional_premium"].null_count() == len(dates_and_seconds)
    assert events["available_at_utc_s"].to_list() == [stamp for _, stamp in dates_and_seconds]
    assert events["effective_trade_date"].to_list() == [
        date(2025, 11, 28), date(2025, 12, 1), date(2025, 12, 26), date(2025, 12, 24),
    ]
    with duckdb.connect() as con:
        for name in DATASETS:
            frame = events if name == "massive_unusual" else _frame(built, name).head(0)
            if name == "daily_rv_intraday":
                frame = _frame(built, name).filter(
                    (pl.col("symbol") == "SPY") & pl.col("trade_date").is_between(date(2025, 11, 26), date(2025, 12, 26)),
                )
            con.register("temporary_rows", frame.to_arrow())
            con.execute(f'CREATE TABLE "{name}" AS SELECT * FROM temporary_rows')
            con.unregister("temporary_rows")
        _create_views(con)
        rows = con.execute(f"""
            SELECT trade_date, list_transform(unusual_at_open, e -> e.source_trade_date),
                   list_transform(unusual_by_close, e -> e.source_trade_date)
            FROM {PANEL} ORDER BY trade_date
        """).fetchall()
    by_date = {day: (opening, closing) for day, opening, closing in rows}
    assert by_date[date(2025, 11, 26)] == (None, None)
    assert by_date[date(2025, 11, 28)] == (None, [date(2025, 11, 26)])
    assert by_date[date(2025, 12, 1)] == ([date(2025, 11, 28)], [date(2025, 11, 28)])
    assert by_date[date(2025, 12, 2)] == (None, None)
    assert by_date[date(2025, 12, 24)] == (None, [date(2025, 12, 24)])
    assert by_date[date(2025, 12, 26)] == ([date(2025, 12, 23)], [date(2025, 12, 23)])


@pytest.mark.parametrize("symbol,today,previous,ratio,n", [
    ("SPY", date(2025, 11, 28), date(2025, 11, 26), 1, 42),
    ("SPY", date(2025, 12, 24), date(2025, 12, 23), 1, 42),
    ("QQQ", date(2026, 5, 27), date(2026, 5, 26), 1, 78),
    ("NVDA", date(2024, 6, 10), date(2024, 6, 7), 10, 78),
])
def test_variance_matches_independent_decimal_reference(built, data_root, symbol, today, previous, ratio, n):
    daily = _frame(built, "daily_rv_intraday")
    row = daily.filter((pl.col("symbol") == symbol) & (pl.col("trade_date") == today)).row(0, named=True)
    assert row["n_bars_rth"] == row["n_expected_bars_rth"] == n
    assert row["is_rth_15m_consistent"] and row["is_quality_eligible"]
    assert row["is_early_close"] is (n == 42)
    reference = _reference_variance(data_root, symbol, today, previous, ratio)
    for metric, expected in reference.items():
        assert row[metric] == pytest.approx(expected, abs=TOLERANCE, rel=0)


def test_grid_and_minute_completeness_are_independent_and_missing_data_remain_null(built):
    day = date(2025, 11, 28)
    previous = date(2025, 11, 26)
    scope = (pl.col("symbol") == "SPY") & pl.col("trade_date").is_in([previous, day])
    five = _frame(built, "rth_5m").filter(scope)
    fifteen = _frame(built, "rth_15m").filter(scope)
    sessions = session_dimensions([day, previous])
    def derive(x, y, dims=sessions):
        return daily_realized_variance(x, y, dims).filter(pl.col("trade_date") == day).row(0, named=True)
    original = derive(five, fifteen)
    def omit_one_minute(frame):
        return frame.with_columns(
            (pl.col("n_source_minutes") - ((pl.col("trade_date") == day) & (pl.col("bucket_id") == 1)).cast(pl.Int32))
            .alias("n_source_minutes"),
        )
    five_short = five.with_columns(
        (pl.col("n_source_minutes") - ((pl.col("trade_date") == day) & (pl.col("bucket_id") == 3)).cast(pl.Int32))
        .alias("n_source_minutes"),
    )
    minute = derive(five_short, omit_one_minute(fifteen))
    assert minute["is_full_5m_grid"] and minute["is_quality_eligible"]
    assert not minute["is_full_source_minutes"]
    assert minute["n_source_minutes_session"] == 209
    assert minute["rv_5m_intraday"] == original["rv_5m_intraday"]
    five_partial = five.filter(~((pl.col("trade_date") == day) & pl.col("bucket_id").is_between(3, 5)))
    fifteen_partial = fifteen.filter(~((pl.col("trade_date") == day) & (pl.col("bucket_id") == 1)))
    missing = derive(five_partial, fifteen_partial)
    assert missing["is_rth_15m_consistent"] and not missing["is_full_5m_grid"]
    parity_failure = derive(five_short, fifteen)
    assert parity_failure["is_full_5m_grid"] and not parity_failure["is_rth_15m_consistent"]
    for row in (missing, parity_failure):
        assert not row["is_quality_eligible"]
        assert all(row[m] is None for m in ("rv_5m_intraday", "bv_5m", "jump_5m", "rv_5m_total"))
    missing_prior = derive(five.filter(pl.col("trade_date") == day), fifteen.filter(pl.col("trade_date") == day))
    assert missing_prior["rv_5m_intraday"] == original["rv_5m_intraday"]
    assert missing_prior["r_overnight_sq"] is None and missing_prior["rv_5m_total"] is None


def test_bar_coverage_is_prefix_only_and_split_and_rv_truncate_exactly(built, data_root):
    end = date(2024, 6, 7)
    symbol = "NVDA"
    raw_five = read_admitted(data_root, "rth_5m", (symbol,)).frame
    raw_fifteen = read_admitted(data_root, "rth_15m", (symbol,)).frame
    raw_splits = read_splits_pit(data_root, symbols=(symbol,)).frame
    retained = pl.col("trade_date") <= end
    five_min = raw_five.filter(retained)
    fifteen_min = raw_fifteen.filter(retained)
    dims = session_dimensions(five_min["trade_date"])
    factors = split_dimensions(raw_splits.filter(retained), five_min)
    short_five = prepare_rth(five_min, "rth_5m", dims, factors)
    short_fifteen = prepare_rth(fifteen_min, "rth_15m", dims, factors)
    full_five = _frame(built, "rth_5m").filter(pl.col("symbol") == symbol)
    assert short_five.equals(full_five.filter(retained))
    daily = _frame(built, "daily_rv_intraday").filter((pl.col("symbol") == symbol) & retained)
    assert daily.equals(daily_realized_variance(short_five, short_fifteen, dims))
    factor_before = full_five.filter(pl.col("trade_date") == end)["price_split_factor"][0]
    next_day = full_five.filter(pl.col("trade_date") == date(2024, 6, 10))
    assert next_day["price_split_factor"][0] == factor_before * 10
    assert next_day["split_ratio_on_trade_date"][0] == 10
    row = next_day.row(0, named=True)
    assert row["open"] == 120.37 and row["close"] > 100
    one_day = raw_five.filter(pl.col("trade_date") == end).head(7)
    interrupted = one_day.filter(pl.col("bucket_id") != 5)
    prefix = prepare_rth(interrupted, "rth_5m", dims, factors)
    assert prefix.head(5).equals(prepare_rth(one_day.head(5), "rth_5m", dims, factors))
    assert prefix["session_coverage_status"][-1] == "PREFIX_WITH_GAPS"
    with duckdb.connect(str(built[0] / CATALOG), read_only=True) as con:
        for dataset in RTH:
            description = con.execute(f"DESCRIBE v_pit_{dataset}").fetchall()
            assert "is_full_rth_session" not in {row[0] for row in description}


def test_entity_quarantine_and_coverage_audit(built):
    _, _, report = built
    for dataset, expected in {"rth_5m": 10349, "rth_15m": 3782, "rth_65m": 886, "reconciled_oi": 352}.items():
        entry = report["datasets"][dataset]
        assert entry["meta_rows_quarantined"] == expected
        assert _frame(built, dataset).filter((pl.col("symbol") == "META") & (pl.col("trade_date") < META_START)).is_empty()
    for universe in ("SPY", "QQQ", "US_FULL", "ADR_DUAL"):
        item = report["daily_completeness"][universe]
        assert item["full_source_minute_sessions"] <= item["full_5m_grid_sessions"]
        assert item["full_grid_with_fewer_minutes_sessions"] == item["full_5m_grid_sessions"] - item["full_source_minute_sessions"]
    assert report["daily_completeness"]["SPY"]["full_grid_with_fewer_minutes_sessions"] == 2


def test_deterministic_artifacts_and_scoped_test_output(built, data_root, tmp_path):
    out, reports, report = built
    other_out, other_reports = tmp_path / "other", tmp_path / "reports"
    other = build_intraday_flow_pipeline(data_root, out_dir=other_out, reports_dir=other_reports, symbols=SYMBOLS)
    assert other == report
    for dataset in DATASETS:
        relative = Path("parquet") / f"{dataset}.parquet"
        assert sha256_file(out / relative) == sha256_file(other_out / relative)
    for extension in ("json", "md"):
        assert (reports / f"{REPORT}.{extension}").read_bytes() == (other_reports / f"{REPORT}.{extension}").read_bytes()
    with (duckdb.connect(str(out / CATALOG), read_only=True) as first,
          duckdb.connect(str(other_out / CATALOG), read_only=True) as second):
        relations = report["validation"]["catalog_rows"]
        assert len(relations) == 15
        for name in relations:
            key = "bar_start_utc_s" if name.removeprefix("v_pit_") in RTH else "trade_date"
            sql = f'SELECT * FROM "{name}" ORDER BY symbol, {key}'
            left = first.execute(sql).fetch_record_batch(65_536)
            right = second.execute(sql).fetch_record_batch(65_536)
            assert left.schema.equals(right.schema, check_metadata=True), name
            for left_batch, right_batch in zip(left, right, strict=True):
                assert left_batch.equals(right_batch), name
    with pytest.raises(ValueError, match="outside its permitted scope"):
        build_intraday_flow_pipeline(data_root, out_dir=TEST_ROOT.parent, reports_dir=tmp_path)

