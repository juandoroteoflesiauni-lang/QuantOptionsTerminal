from bisect import bisect_right
from dataclasses import fields, replace
from datetime import date, datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path

import duckdb
import numpy as np
import pytest

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from volatility_vrp.v2_1.intraday_features import (
    HoldoutBarrierBreachError,
    Observation,
    build_intraday_features,
    load_intraday_observations,
)
from volatility_vrp.v2_2 import orats_features as p1


_REPO = Path(__file__).resolve().parents[4]
_FIXTURE = _REPO / "fixtures/v2_2_orats_features_reference.json"
_TABLE_NUMERICS = {
    "orats_cores": ("or_iv_xern_20d_dec", "iv_30d_dec", "ex_ern_iv_30d_dec", "or_hv_5d_dec"),
    "orats_summaries": ("contango", "r_slp_30", "skewing"),
    "orats_wham": ("iv_d5", "ivExMacro_d5", "hv_d5", "impliedVsRealized_d5", "contango10d"),
}


@pytest.fixture(scope="module")
def reference():
    return json.loads(_FIXTURE.read_text(encoding="utf-8"))


def _number(value):
    return np.nan if value is None else float(value)


def _readonly(values):
    array = np.asarray([_number(value) for value in values])
    array.setflags(write=False)
    return array


def _intraday(dates, rv):
    grid = build_intraday_features((Observation(dates[0], None, None), Observation(dates[-1], None, None)))
    assert grid.dates == dates
    return replace(grid, rv_total=_readonly(rv))


def _equal_with_nan(actual, expected):
    actual = np.asarray(actual, dtype=np.float64)
    expected = np.asarray(expected, dtype=np.float64)
    missing = np.isnan(expected)
    np.testing.assert_array_equal(np.isnan(actual), missing)
    nonzero = ~missing & (expected != 0.0)
    zero = expected == 0.0
    np.testing.assert_allclose(actual[nonzero], expected[nonzero], rtol=1e-9, atol=0.0)
    np.testing.assert_allclose(actual[zero], expected[zero], rtol=0.0, atol=1e-9)


def _equal_bits(actual, expected):
    if np.issubdtype(actual.dtype, np.floating):
        np.testing.assert_array_equal(np.isnan(actual), np.isnan(expected))
        present = ~np.isnan(expected)
        np.testing.assert_array_equal(actual[present].view(np.uint64), expected[present].view(np.uint64))
    else:
        np.testing.assert_array_equal(actual, expected)


def test_feature_reference_alignment_identity_and_immutability(reference):
    case = reference["features"]
    inputs = case["inputs"]
    first = date(2024, 1, 2)
    dates = tuple(day for i in range(110) if get_session_bounds(day := first + timedelta(days=i))
                  is not None)[:len(inputs["rv_total"])]
    intraday = _intraday(dates, inputs["rv_total"])
    original = intraday.rv_total.copy()

    def snapshots(table, snapshot_type, numeric_fields):
        rows = {}
        for index, values in inputs[table].items():
            day = dates[int(index)]
            previous = day - timedelta(days=1)
            while get_session_bounds(previous) is None:
                previous -= timedelta(days=1)
            rows[("SPY", day)] = snapshot_type(previous, *(_number(values.get(name)) for name in numeric_fields))
        return rows

    raw = p1.OratsSnapshots(
        snapshots("cores", p1.CoreSnapshot, _TABLE_NUMERICS["orats_cores"]),
        snapshots("summaries", p1.SummarySnapshot, _TABLE_NUMERICS["orats_summaries"]),
        snapshots("wham", p1.WhamSnapshot, _TABLE_NUMERICS["orats_wham"]),
    )
    actual = p1.build_orats_features(intraday, raw, symbol="SPY")
    assert {field.name for field in fields(actual)} == case["expected"].keys()
    for name, expected in case["expected"].items():
        _equal_with_nan(getattr(actual, name), expected)
    log_vrp_identity = actual.ln_iv_xern_20d_daily - np.log(actual.rv_20d_mean)
    np.testing.assert_array_equal(np.isnan(actual.log_vrp_20d), np.isnan(log_vrp_identity))
    np.testing.assert_allclose(actual.log_vrp_20d, log_vrp_identity, rtol=0.0, atol=1e-14)
    _equal_bits(intraday.rv_total, original)
    assert np.isnan(actual.or_iv_xern_20d_dec[20:23]).all()
    assert np.isnan(actual.or_iv_xern_20d_dec[24])
    assert round(actual.wham_implied_vs_hv_d5[4], 4) == 0.8565


def test_forecast_reference(reference):
    for case in reference["forecast"]:
        iv = _number(case["iv"])
        rv = _number(case["rv"])
        actual = p1.compute_forecast_log_vrp(iv, rv, iv_calendar_basis=case["basis"])
        _equal_with_nan(actual, case["value"])
    iv = _readonly([0.25, -0.0662, 0.20])
    rv = _readonly([0.00015, 0.00015, 0.0])
    _equal_with_nan(p1.compute_forecast_log_vrp(iv, rv), [reference["forecast"][0]["value"], None, None])


@pytest.mark.parametrize("basis", [0.0, -252.0, np.nan, np.inf, -np.inf, True, np.bool_(True)])
def test_forecast_rejects_invalid_basis(basis):
    with pytest.raises(ValueError, match="finite and positive"):
        p1.compute_forecast_log_vrp(0.2, 0.001, iv_calendar_basis=basis)


@pytest.mark.parametrize("name", ["expanding", "rolling", "constant_decimal", "quartile_ties",
                                  "wide_finite_history", "tiny_finite_history"])
def test_regime_reference(name, reference):
    case = reference["regimes"][name]
    inputs = case["inputs"]
    premium, contango = _readonly(inputs["log_vrp"]), _readonly(inputs["contango"])
    actual = p1.classify_vrp_v2_regimes(premium, contango, min_history=inputs["min_history"],
                                         history_window=inputs["history_window"])
    expected = case["expected"]
    assert {field.name for field in fields(actual)} == expected.keys()
    for name in ("p25", "p75", "zscore"):
        _equal_with_nan(getattr(actual, name), expected[name])
    np.testing.assert_array_equal(actual.history_count, expected["history_count"])
    np.testing.assert_array_equal(actual.regime, expected["regime"])


def test_regime_strict_boundaries():
    actual = p1.classify_vrp_v2_regimes([-2, -2, -4, -4, -10, 3], [-1, -1, 0, -1, 0, np.nan], min_history=2)
    assert actual.regime.tolist() == ["UNAVAILABLE", "UNAVAILABLE", "COMPRESSED_VRP", "STRESS_INVERTED",
                                      "COMPRESSED_VRP", "UNAVAILABLE"]
    assert np.isnan(actual.zscore[2])
    assert np.isfinite(actual.zscore[-1])
    constant = p1.classify_vrp_v2_regimes([0.1] * 40 + [0.1], [0.0] * 41)
    assert constant.regime[-2:].tolist() == ["UNAVAILABLE", "NEUTRAL_VRP"]
    assert np.isnan(constant.zscore[-1])
    for args in (([1.0], [], 1, None), ([], [], 0, None), ([], [], 2, 1)):
        with pytest.raises(ValueError):
            p1.classify_vrp_v2_regimes(args[0], args[1], min_history=args[2], history_window=args[3])


@pytest.mark.parametrize("name", ["min_history", "history_window"])
@pytest.mark.parametrize("value", [True, np.bool_(True), float("nan"), float("inf"), 2.5, 2.0, 0, -1])
def test_regime_rejects_invalid_history_lengths(name, value):
    kwargs = {"min_history": 1, name: value}
    with pytest.raises(ValueError, match=name):
        p1.classify_vrp_v2_regimes([0.0], [0.0], **kwargs)


def test_regime_accepts_numpy_integer_history_lengths():
    result = p1.classify_vrp_v2_regimes([0.5, 0.5, 0.5], [0.0] * 3,
                                        min_history=np.int64(2), history_window=np.int32(2))
    assert result.regime.tolist() == ["UNAVAILABLE", "UNAVAILABLE", "NEUTRAL_VRP"]


def _synthetic_row(trade, effective, **overrides):
    return dict(symbol="SPY", trade_date=trade, source_trade_date=trade, available_trade_date=effective,
                effective_trade_date=effective, availability_status="AVAILABLE", availability_timing="NEXT_SESSION_OPEN",
                pit_eligible=True, is_quality_eligible=True) | overrides


def _write_catalog(path, by_table):
    columns = (
        ("symbol", "VARCHAR"), ("trade_date", "DATE"), ("source_trade_date", "DATE"),
        ("available_trade_date", "DATE"), ("effective_trade_date", "DATE"), ("availability_status", "VARCHAR"),
        ("availability_timing", "VARCHAR"), ("pit_eligible", "BOOLEAN"), ("is_quality_eligible", "BOOLEAN"),
    )
    with duckdb.connect(str(path)) as db:
        for table, numeric in _TABLE_NUMERICS.items():
            timing = (("wham_quote_ts_et", "TIMESTAMPTZ"), ("hv_as_of", "DATE")) if table == "orats_wham" else (
                ("source_quote_ts_utc_s", "BIGINT"),
            )
            schema = (*columns, *timing, *((name, "DOUBLE") for name in numeric))
            db.execute(f"CREATE TABLE {table} ({', '.join(f'{name} {dtype}' for name, dtype in schema)})")
            rows = by_table.get(table, ())
            if rows:
                parameters = [[row.get(name) for name, _ in schema] for row in rows]
                db.executemany(f"INSERT INTO {table} VALUES ({', '.join('?' for _ in schema)})", parameters)


def test_loader_censors_sql_and_joins_effective_dates(tmp_path, monkeypatch):
    path = tmp_path / "pit_catalog.duckdb"
    may20, may21, may22, may26, may27, may28 = (date(2026, 5, day) for day in (20, 21, 22, 26, 27, 28))
    through_close = get_session_bounds(may26).rth_close_utc_s
    old_meta = date(2022, 6, 8)
    new_meta = date(2022, 6, 9)
    base = _synthetic_row(may20, may21, or_iv_xern_20d_dec=0.2, contango=-0.4, r_slp_30=2.0, skewing=3.0,
                          iv_d5=0.1809, ivExMacro_d5=0.142, hv_d5=0.1755)
    valid = [base, _synthetic_row(may22, may26, or_iv_xern_20d_dec=-0.0662),
             _synthetic_row(new_meta, date(2022, 6, 10), symbol="META", or_iv_xern_20d_dec=0.3)]
    excluded = [
        base | {"availability_status": "NEXT_SESSION_BEYOND_PIT_CUTOFF"},
        base | {"availability_timing": "AS_OF_CLOSE"},
        base | {"pit_eligible": False},
        base | {"is_quality_eligible": False},
        base | {"effective_trade_date": None},
        base | {"effective_trade_date": may20},
        base | {"source_trade_date": may22},
        base | {"trade_date": may27},
        base | {"source_trade_date": may27},
        base | {"available_trade_date": may27},
        base | {"available_trade_date": may22},
        _synthetic_row(may26, may27),
        _synthetic_row(may27, may28),
        _synthetic_row(may28, may28),
        _synthetic_row(old_meta, new_meta, symbol="META"),
        base | {"symbol": "NVDA"},
    ]
    # Each timing violation would duplicate a valid key if SQL admitted it.
    future = datetime.fromtimestamp(through_close + 0.25, tz=timezone.utc)
    quote_violation = base | {"source_quote_ts_utc_s": through_close + 1}
    _write_catalog(path, {
        "orats_cores": [*valid, *excluded, quote_violation],
        "orats_summaries": [*valid, *excluded, quote_violation],
        "orats_wham": [*valid, *excluded, base | {"hv_as_of": may27}, base | {"hv_as_of": may21},
                       base | {"wham_quote_ts_et": future}],
    })

    results = []
    connect = duckdb.connect
    assert_pit_columns = p1.assert_pit_columns

    def check_readonly(*args, **kwargs):
        assert kwargs["read_only"] is True
        return connect(*args, **kwargs)

    def inspect_returned_columns(columns, **kwargs):
        assert_pit_columns(columns, **kwargs)
        results.append(len(columns["symbol"]))

    monkeypatch.setattr(p1.duckdb, "connect", check_readonly)
    monkeypatch.setattr(p1, "assert_pit_columns", inspect_returned_columns)
    monkeypatch.setenv("V2_1_DAILY_CATALOG", str(path))
    snapshots = p1.load_orats_snapshots(through=may26, symbols=("SPY", "META"))
    assert results == [3, 3, 3]
    expected_keys = {("SPY", may21), ("SPY", may26), ("META", date(2022, 6, 10))}
    for table in (snapshots.cores, snapshots.summaries, snapshots.wham):
        assert table.keys() == expected_keys
        assert table["SPY", may21].source_trade_date == may20

    intraday = _intraday((may20, may21, may22, may26), [0.0001] * 4)
    actual = p1.build_orats_features(intraday, snapshots, symbol="SPY")
    _equal_with_nan(actual.or_iv_xern_20d_dec, [None, 0.2, None, None])
    _equal_with_nan(actual.contango, [None, -0.4, None, None])
    assert round(actual.wham_implied_vs_hv_d5[1], 4) == 0.8565

    with pytest.raises(HoldoutBarrierBreachError, match="Requested cutoff"):
        p1.load_orats_snapshots(through=may28)


@pytest.mark.parametrize("table", tuple(_TABLE_NUMERICS))
def test_loader_fails_closed_on_duplicate_effective_date(tmp_path, table):
    path = tmp_path / "pit_catalog.duckdb"
    effective = date(2026, 5, 27)
    rows = [_synthetic_row(date(2026, 5, day), effective) for day in (22, 26)]
    _write_catalog(path, {table: rows})
    with pytest.raises(ValueError, match=rf"Duplicate {table} snapshot"):
        p1.load_orats_snapshots(path, symbols=("SPY",))


@pytest.mark.parametrize(("table", "column", "bad_value", "message"), [
    ("orats_cores", "effective_trade_date", "2026-05-21", "violates strict NEXT_SESSION_OPEN"),
    ("orats_cores", "effective_trade_date", "2026-05-20", "violates strict NEXT_SESSION_OPEN"),
    ("orats_cores", "source_trade_date", "NaT", "violates strict NEXT_SESSION_OPEN"),
    ("orats_cores", "effective_trade_date", "NaT", "violates strict NEXT_SESSION_OPEN"),
    ("orats_cores", "available_trade_date", "2026-05-27", "exceeds requested cutoff"),
    ("orats_cores", "available_trade_date", "2026-05-26", "requires available_trade_date <= effective_trade_date"),
    ("orats_cores", "trade_date", "2026-05-28", "exceeds the sealed PIT cutoff"),
    ("orats_cores", "source_quote_ts_utc_s", 1779825601, "exceeds the cutoff session close"),
    ("orats_wham", "hv_as_of", "2026-05-27", "hv_as_of exceeds requested cutoff"),
    ("orats_wham", "hv_as_of", "2026-05-22", "requires hv_as_of <= source_trade_date"),
    ("orats_wham", "wham_quote_utc_s", 1779825600.25, "wham_quote_utc_s exceeds the cutoff session close"),
])
def test_loader_runtime_barrier_if_query_returns_invalid_row(tmp_path, monkeypatch, table, column, bad_value, message):
    path = tmp_path / "pit_catalog.duckdb"
    through = date(2026, 5, 26)
    row = _synthetic_row(date(2026, 5, 21), date(2026, 5, 22))
    _write_catalog(path, {table: [row]})
    connect = duckdb.connect

    class InvalidQueryResult:
        def __init__(self, *args, **kwargs):
            self.connection = connect(*args, **kwargs)

        def __enter__(self):
            return self

        def __exit__(self, *exc_info):
            self.connection.close()

        def execute(self, sql, params):
            self.connection.execute(sql, params)
            return self

        def fetchnumpy(self):
            result = self.connection.fetchnumpy()
            if len(result["symbol"]):
                result[column] = np.asarray([bad_value], dtype=result[column].dtype)
            return result

    monkeypatch.setattr(p1.duckdb, "connect", InvalidQueryResult)
    with pytest.raises(HoldoutBarrierBreachError, match=message):
        p1.load_orats_snapshots(path, through=through, symbols=("SPY",))


_REAL_SYMBOLS = ("SPY", "NVDA", "GGAL", "SIVB")
_REAL_CUTS = (date(2021, 9, 30), date(2022, 1, 13), date(2023, 2, 24), date(2024, 6, 28), date(2025, 9, 30))


@pytest.fixture(scope="module")
def real_catalogs():
    root = Path("C:/dev/QuantOptionsTerminal/research/options_pit_pipeline/out")
    paths = (
        Path(os.environ.get("V2_1_DAILY_CATALOG", root / "pit_catalog.duckdb")),
        Path(os.environ.get("V2_1_INTRADAY_CATALOG", root / "intraday_flow/pit_intraday_flow_catalog.duckdb")),
    )
    missing = [str(path) for path in paths if not path.is_file()]
    if missing:
        pytest.skip(f"Real PIT catalogs not found: {', '.join(missing)}")
    return paths


def _build_real_inputs(real_catalogs, through):
    daily, intraday = real_catalogs
    snapshots = p1.load_orats_snapshots(daily, through=through, symbols=_REAL_SYMBOLS)
    observations = load_intraday_observations(intraday, through=through, symbols=_REAL_SYMBOLS)
    return snapshots, {symbol: build_intraday_features(rows) for symbol, rows in observations.items()}


def _evaluate(intraday, snapshots, symbol):
    features = p1.build_orats_features(intraday, snapshots, symbol=symbol)
    return (features, p1.classify_vrp_v2_regimes(features.log_vrp_20d, features.contango),
            p1.classify_vrp_v2_regimes(features.log_vrp_20d, features.contango, history_window=60))


def test_real_causal_truncation_and_wham_parity(real_catalogs):
    full_snapshots, full_intraday = _build_real_inputs(real_catalogs, p1.MAX_TRADE_DATE)
    full_results = {symbol: _evaluate(full_intraday[symbol], full_snapshots, symbol) for symbol in _REAL_SYMBOLS}
    assert full_intraday["SIVB"].dates[-1] == date(2023, 3, 9)
    strict_cuts = {("SIVB", date(2023, 2, 24)), ("GGAL", date(2025, 9, 30))}
    for through in _REAL_CUTS:
        snapshots, intraday = _build_real_inputs(real_catalogs, through)
        for symbol in _REAL_SYMBOLS:
            n = bisect_right(full_intraday[symbol].dates, through)
            assert n > 0, (through, symbol)
            assert intraday[symbol].dates == full_intraday[symbol].dates[:n]
            prefix = _evaluate(intraday[symbol], snapshots, symbol)
            for truncated, full in zip(prefix, full_results[symbol], strict=True):
                for field in fields(truncated):
                    _equal_bits(getattr(truncated, field.name), getattr(full, field.name)[:n])
            if (symbol, through) in strict_cuts:
                assert len(intraday[symbol].dates) < len(full_intraday[symbol].dates), (through, symbol)
                assert np.any(prefix[1].regime != "UNAVAILABLE"), (through, symbol)

    derived = full_results["SPY"][0].wham_implied_vs_hv_d5
    compared = []
    for i, day in enumerate(full_intraday["SPY"].dates):
        row = full_snapshots.wham.get(("SPY", day))
        if (row is not None and math.isfinite(row.impliedVsRealized_d5)
                and math.isfinite(row.iv_d5) and row.iv_d5 > 0.0
                and math.isfinite(row.hv_d5) and row.hv_d5 > 0.0):
            assert np.isfinite(derived[i]), day
            compared.append(abs(derived[i] - row.impliedVsRealized_d5))
    assert compared, "SPY has no overlapping WHAM ratios to compare"
    assert max(compared) <= 0.015
