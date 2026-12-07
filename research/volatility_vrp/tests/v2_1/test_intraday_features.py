"""Independent parity, SQL barrier and sealed catalog checks for P2."""

from __future__ import annotations

import json
import math
import os
import pickle
from collections import Counter
from dataclasses import replace
from datetime import date
from pathlib import Path

import duckdb
import numpy as np
import pytest

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from validation_harness import HoldoutBarrierBreachError
from volatility_vrp.v2_1 import intraday_features as p2


FIXTURE_PATH = Path(__file__).resolve().parents[4] / "fixtures/v2_1_intraday_features_reference.json"
MODES = ("primary", "full_minutes", "exclude_early_close")
REAL_SYMBOLS = ("SPY", "NVDA", "GGAL", "SIVB")
REAL_CUTS = tuple(map(date.fromisoformat, (
    "2021-02-26", "2021-11-26", "2022-03-31", "2022-10-21", "2023-02-15",
)))


def _create_catalog(path, rows):
    bar_rows, rv_rows, ohlcv_rows, split_rows = [], [], [], []
    for symbol, day, row, available_override in rows:
        bounds = get_session_bounds(day)
        factor, ratio, status = row["factor"], row["ratio"], row["status"]
        dates = (row.get("source_trade_date", day), row.get("available_trade_date", day),
                 row.get("effective_trade_date", day))
        for bucket, opening, high, low, close, volume, minutes in row["bars"]:
            start = bounds.rth_open_utc_s + 300 * bucket
            end = start + 300
            effective = end if available_override is None else available_override
            bar_rows.append((symbol, day, *dates, effective, start, end, bucket, opening, high, low,
                             close, volume, minutes, True, status, factor, ratio))
        quality, full, early, overnight, intra, on_sq, total = row["rv"]
        effective = bounds.rth_close_utc_s if available_override is None else available_override
        rv_rows.append((symbol, day, *dates, effective, True, quality, full, early, overnight, intra, on_sq, total))
        bars = row["bars"]
        avail = "NEXT_SESSION_BEYOND_PIT_CUTOFF" if day == p2.MAX_TRADE_DATE else "AVAILABLE"
        ohlcv_rows.append((symbol, day, *dates, bounds.rth_open_utc_s, bars[0][1], max(b[2] for b in bars),
                           min(b[3] for b in bars), bars[-1][4], math.fsum(b[5] for b in bars),
                           sum(b[6] for b in bars), avail))
        if status == "SAFE_VERIFIED":
            split_rows.append((symbol, day, *dates, True, 1.0, ratio))
    with duckdb.connect(str(path)) as db:
        db.begin()
        db.execute("""CREATE TABLE rth_5m (
            symbol VARCHAR, trade_date DATE, source_trade_date DATE, available_trade_date DATE,
            effective_trade_date DATE, effective_at_utc_s BIGINT,
            time BIGINT, bar_end_utc_s BIGINT, bucket_id INTEGER, open DOUBLE, high DOUBLE, low DOUBLE,
            close DOUBLE, volume DOUBLE, n_source_minutes INTEGER, pit_eligible BOOLEAN,
            split_status VARCHAR, price_split_factor DOUBLE, split_ratio_on_trade_date DOUBLE)""")
        db.execute("""CREATE TABLE daily_rv_intraday (
            symbol VARCHAR, trade_date DATE, source_trade_date DATE, available_trade_date DATE,
            effective_trade_date DATE, effective_at_utc_s BIGINT,
            pit_eligible BOOLEAN, is_quality_eligible BOOLEAN, is_full_rth_session BOOLEAN,
            is_early_close BOOLEAN, is_overnight_eligible BOOLEAN, rv_5m_intraday DOUBLE,
            r_overnight_sq DOUBLE, rv_5m_total DOUBLE)""")
        db.execute("""CREATE TABLE ohlcv (
            symbol VARCHAR, trade_date DATE, source_trade_date DATE, available_trade_date DATE,
            effective_trade_date DATE, time BIGINT, open DOUBLE, high DOUBLE, low DOUBLE,
            close DOUBLE, volume DOUBLE, bar_count INTEGER, availability_status VARCHAR)""")
        db.execute("""CREATE TABLE splits (
            symbol VARCHAR, trade_date DATE, source_trade_date DATE, available_trade_date DATE,
            effective_trade_date DATE, safe_to_apply BOOLEAN,
            split_from_canonical DOUBLE, split_to_canonical DOUBLE)""")
        for table, values in (("rth_5m", bar_rows), ("daily_rv_intraday", rv_rows),
                              ("ohlcv", ohlcv_rows), ("splits", split_rows)):
            if values:
                placeholders = ",".join("?" for _ in values[0])
                db.executemany(f"INSERT INTO {table} VALUES ({placeholders})", values)
        db.commit()


@pytest.fixture(scope="module")
def fixture_observations(tmp_path_factory):
    fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    path = tmp_path_factory.mktemp("p2_reference") / "catalog.duckdb"
    _create_catalog(path, [("SPY", date.fromisoformat(day), row, None)
                           for day, row in fixture["observations"].items()])
    observations = p2.load_intraday_observations(path, symbols=("SPY",))["SPY"]
    return fixture, observations


def _assert_parity(actual, reference):
    expected = np.asarray(reference, dtype=float)
    np.testing.assert_array_equal(np.isnan(actual), np.isnan(expected))
    np.testing.assert_allclose(actual, expected, atol=1e-9, rtol=1e-9, equal_nan=True)


@pytest.mark.parametrize("mode", MODES)
def test_independent_feature_and_target_parity(fixture_observations, mode):
    fixture, observations = fixture_observations
    original = pickle.dumps(observations)
    features = p2.build_intraday_features(observations, admission=mode)
    expected = fixture["expected"][mode]
    assert [day.isoformat() for day in features.dates] == fixture["dates"]
    np.testing.assert_array_equal(features.admitted, expected["admitted"])
    for name in ("rs_pos", "rs_neg", "atr14_var_proxy", "rw21_rv", "c_c"):
        _assert_parity(getattr(features, name), expected[name])
    _assert_parity(features.c_a, np.asarray(expected["c_c"], dtype=float)[:, :3])
    _assert_parity(features.c_b, np.asarray(expected["c_c"], dtype=float)[:, :5])
    for h, targets in features.targets.items():
        value, valid, end, reason = zip(*expected["targets"][str(h)])
        _assert_parity(targets.variance, value)
        np.testing.assert_array_equal(targets.valid, valid)
        np.testing.assert_array_equal(targets.label_end_idx, end)
        np.testing.assert_array_equal(targets.label_end_idx[~targets.valid],
                                      np.flatnonzero(~targets.valid) + h)
        assert targets.reason == reason
        if mode == "primary":
            assert "CENSORED_NONPOSITIVE_TARGET" in reason
    assert pickle.dumps(observations) == original


def test_explicit_session_edges(fixture_observations):
    _, observations = fixture_observations
    features = p2.build_intraday_features(observations)
    date_index = {day.isoformat(): i for i, day in enumerate(features.dates)}
    rows = {obs.trade_date.isoformat(): obs for obs in observations}
    assert rows["2021-11-26"].rollup.n_bars == 42
    assert rows["2021-12-07"].rollup.n_bars == 77
    assert rows["2021-11-10"].rollup.split_factor == 2.0
    assert rows["2021-11-10"].rollup.adjusted[4] == rows["2021-11-10"].rollup.raw[4] / 2.0
    assert np.isnan(rows["2021-12-15"].rollup.adjusted).all()
    after_gap, after_split = (date_index[d] for d in ("2021-12-13", "2021-12-16"))
    assert np.isnan(features.r_on[after_gap])
    assert np.isfinite(features.r_on[after_split])
    assert features.r_on[after_split] == math.log(
        rows["2021-12-16"].rollup.raw[0] / rows["2021-12-15"].rollup.raw[3]
    )
    assert np.isnan(features.atr14_var_proxy[[after_gap, after_split]]).all()
    assert np.isnan(features.c_c[date_index["2021-12-10"]]).all()
    assert features.rs_pos[date_index["2021-10-20"]] == 0.0
    assert features.c_c[date_index["2021-10-20"], 7] < 0.0
    assert features.c_c[date_index["2021-11-10"], 5] == 0.0
    assert np.isnan(features.rv_total[date_index["2021-11-18"]])
    up, overnight_only = (date_index[d] for d in ("2022-01-31", "2022-02-01"))
    assert features.rs_neg[up] == 0.0 and features.rs_pos[up] > 0.0
    assert features.c_c[up, 3] == -1.0
    assert features.rv_intraday[overnight_only] == 0.0 and features.overnight_sq[overnight_only] > 0.0
    assert features.c_c[overnight_only, 5] == 1.0
    assert np.isnan(features.c_c[overnight_only, 3])
    count, _ = _check_catalog_overnights(observations, features.dates, "SPY")
    assert count == sum(row.rv.overnight_eligible for row in observations)


@pytest.mark.parametrize("field", ("overnight_sq", "total"))
def test_missing_catalog_variance_propagates_to_features_and_target(fixture_observations, field):
    _, original = fixture_observations
    i = 10
    obs = original[i]
    missing = replace(obs, rv=replace(obs.rv, **{field: math.nan}))
    observations = (*original[:i], missing, *original[i + 1:])
    features = p2.build_intraday_features(observations)
    j = features.dates.index(obs.trade_date)
    assert np.isfinite(features.r_on[j])
    assert np.isnan(features.overnight_sq[j]) == (field == "overnight_sq")
    assert np.isnan(features.rv_total[j])
    assert np.isnan(features.c_c[j, (0, 5, 7)]).all()
    for target in features.targets.values():
        assert np.isnan(target.variance[j - 1])
        assert target.reason[j - 1] == "CENSORED_INELIGIBLE_FUTURE_SESSION"


@pytest.mark.parametrize("field", ("intraday", "overnight_sq", "total"))
@pytest.mark.parametrize("value", (math.inf, -math.inf))
def test_infinite_catalog_variance_fails_closed(fixture_observations, field, value):
    _, observations = fixture_observations
    obs = observations[0]
    bad = replace(obs, rv=replace(obs.rv, **{field: value}))
    with pytest.raises(ValueError, match="Infinite catalog variance"):
        p2.build_intraday_features((bad,))


def test_reconciliation_uses_absolute_floor_and_relative_tolerance():
    day = date(2021, 11, 10)
    p2._reconcile(5e-16, 0.0, "variance", day)
    p2._reconcile(1e6 + 5e-10, 1e6, "variance", day)
    with pytest.raises(ValueError, match="reconciliation failed"):
        p2._reconcile(1e6 + 5e-9, 1e6, "variance", day)


def test_sql_cutoff_quarantine_and_read_only(tmp_path, monkeypatch):
    fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    row = fixture["observations"]["2021-10-04"]
    split_row = {**row, "factor": 2.0, "ratio": 2.0, "status": "SAFE_VERIFIED"}
    path = tmp_path / "catalog.duckdb"
    old_meta = date(2022, 6, 8)
    new_meta = date(2022, 6, 9)
    holdout = date(2026, 5, 28)
    _create_catalog(path, [
        ("SPY", p2.MAX_TRADE_DATE, split_row, None), ("SPY", holdout, split_row, None),
        ("QQQ", p2.MAX_TRADE_DATE, row, p2.MAX_UTC_S + 1),
        ("META", old_meta, split_row, None), ("META", new_meta, row, None),
    ])
    seen = []
    connect = duckdb.connect
    guard = p2.assert_pit_columns

    def audited_connect(*args, **kwargs):
        assert kwargs["read_only"] is True
        return connect(*args, **kwargs)

    def audited_guard(columns, **kwargs):
        seen.extend(zip(columns["symbol"], columns["trade_date"].astype("datetime64[D]").astype(date)))
        guard(columns, **kwargs)

    monkeypatch.setattr(duckdb, "connect", audited_connect)
    monkeypatch.setattr(p2, "assert_pit_columns", audited_guard)
    rows = p2.load_intraday_observations(path, symbols=("SPY", "META", "QQQ"))
    assert set(seen) == {("SPY", p2.MAX_TRADE_DATE), ("META", new_meta)}
    assert tuple(obs.trade_date for obs in rows["SPY"]) == (p2.MAX_TRADE_DATE,)
    assert p2.build_intraday_features(rows["SPY"]).admitted.tolist() == [True]
    assert tuple(obs.trade_date for obs in rows["META"]) == (new_meta,)
    assert rows["QQQ"] == ()
    seen.clear()
    _, splits = p2.load_daily_audit(path)
    assert set(seen) == {("SPY", p2.MAX_TRADE_DATE), ("META", new_meta), ("QQQ", p2.MAX_TRADE_DATE)}
    assert splits["symbol"].tolist() == ["SPY"]
    with pytest.raises(HoldoutBarrierBreachError):
        p2.load_intraday_observations(path, through=holdout)


def test_sql_pushes_down_source_availability_and_effective_dates(tmp_path):
    row = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))["observations"]["2021-10-04"]
    through = date(2026, 5, 26)
    late = date(2026, 5, 28)
    cases = {
        "SPY": {"effective_trade_date": None},
        "QQQ": {"available_trade_date": p2.MAX_TRADE_DATE},
        "DIA": {"source_trade_date": late},
        "IWM": {"available_trade_date": late},
        "XLK": {"effective_trade_date": late},
    }
    path = tmp_path / "temporal.duckdb"
    _create_catalog(path, [(symbol, through, {**row, **dates}, None) for symbol, dates in cases.items()])
    data = p2.load_intraday_observations(path, through=through, symbols=tuple(cases))
    assert {symbol for symbol, observations in data.items() if observations} == {"SPY"}
    assert data["SPY"][0].rollup is not None and data["SPY"][0].rv is not None
    ohlcv, _ = p2.load_daily_audit(path, through=through)
    assert ohlcv["symbol"].tolist() == ["SPY"]
    later = p2.load_intraday_observations(path, symbols=tuple(cases))
    assert {symbol for symbol, observations in later.items() if observations} == {"SPY", "QQQ"}


@pytest.mark.parametrize("table", ("rth_5m", "daily_rv_intraday"))
def test_intraday_schema_requires_effective_seconds(tmp_path, table):
    path = tmp_path / "bad_schema.duckdb"
    _create_catalog(path, [])
    with duckdb.connect(str(path)) as db:
        db.execute(f"ALTER TABLE {table} DROP COLUMN effective_at_utc_s")
    with pytest.raises(HoldoutBarrierBreachError, match=f"{table}.*effective_at_utc_s"):
        p2.load_intraday_observations(path, symbols=("SPY",))


def test_intraday_schema_without_close_still_excludes_late_seconds(tmp_path):
    row = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))["observations"]["2021-10-04"]
    through = date(2026, 5, 26)
    close = get_session_bounds(through).rth_close_utc_s
    path = tmp_path / "close_cutoff.duckdb"
    _create_catalog(path, [("SPY", through, row, None), ("QQQ", through, row, close + 1)])
    for vintage in (through, p2.MAX_TRADE_DATE):
        result = p2.load_intraday_observations(path, through=vintage, symbols=("SPY", "QQQ"))
        assert result["SPY"][0].rollup is not None and result["SPY"][0].rv is not None
        assert result["QQQ"] == ()


def test_unknown_split_status_keeps_raw_prices_only(tmp_path):
    row = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))["observations"]["2021-10-04"]
    path = tmp_path / "unknown_split.duckdb"
    _create_catalog(path, [("SPY", date(2021, 10, 4), {**row, "status": "UNKNOWN"}, None)])
    observations = p2.load_intraday_observations(path, symbols=("SPY",))["SPY"]
    rollup = observations[0].rollup
    assert np.isfinite(rollup.raw).all()
    assert np.isnan(rollup.adjusted).all()
    assert not p2.build_intraday_features(observations).admitted.any()


@pytest.mark.parametrize(("column", "value"), [
    ("trade_date", np.datetime64("2026-05-28")),
    ("source_trade_date", np.datetime64("2026-05-28")),
    ("effective_at_utc_s", 1779912001),
    ("time", 1779912000000),
    ("other_timestamp", np.datetime64("2026-05-27T20:00:01")),
    ("event_date", np.datetime64("2026-05-27T20:00:00.000000001")),
])
def test_barrier_rejects_late_columns_directly(column, value):
    with pytest.raises(HoldoutBarrierBreachError, match=column):
        p2.assert_pit_columns({column: np.asarray([value])}, timestamp_columns=("event_date",))


def test_pilot_universes():
    universes = p2.load_universes()
    assert {key: len(value) for key, value in universes.items()} == {
        "SPY": 1, "QQQ": 1, "US_INDEX": 6, "US_FULL": 44, "ADR_DUAL": 12, "BYMA_LITE": 0,
    }
    assert set(universes["SPY"]) < set(universes["US_INDEX"]) < set(universes["US_FULL"])
    assert set(universes["US_FULL"]).isdisjoint(universes["ADR_DUAL"])


@pytest.fixture(scope="module")
def real_catalogs():
    names = ("V2_1_INTRADAY_CATALOG", "V2_1_DAILY_CATALOG")
    if not all(os.environ.get(name) for name in names):
        pytest.skip("Real catalog paths must be supplied as V2_1_INTRADAY_CATALOG and V2_1_DAILY_CATALOG")
    return tuple(Path(os.environ[name]) for name in names)


@pytest.fixture(scope="module")
def real_observations(real_catalogs):
    return p2.load_intraday_observations(real_catalogs[0])


def _array_bits_equal(left, right):
    np.testing.assert_array_equal(left, right)
    finite = np.isfinite(left)
    np.testing.assert_array_equal(left[finite].view(np.uint64), right[finite].view(np.uint64))


def _assert_factors(observations, splits, symbol):
    days = splits["trade_date"].astype("datetime64[D]").astype(date)
    verified = (splits["symbol"] == symbol) & splits["safe_to_apply"]
    ratios = np.asarray(splits["split_to_canonical"][verified]) / np.asarray(splits["split_from_canonical"][verified])
    events = tuple(zip(days[verified], ratios))
    for row in observations:
        if row.rollup is None:
            continue
        factor = math.prod(ratio for day, ratio in events if day <= row.trade_date)
        assert row.rollup.split_factor == factor, (symbol, row.trade_date)


def _check_catalog_overnights(rows, dates, symbol):
    observed = {row.trade_date: row for row in rows}
    errors = []
    for i, day in enumerate(dates):
        row = observed.get(day)
        if row is None or row.rv is None or not row.rv.overnight_eligible:
            continue
        assert i > 0, (symbol, day)
        prior = observed[dates[i - 1]].rollup
        assert prior.has_session_close and math.isfinite(prior.raw[3]), (symbol, day)
        raw_gap = math.log(row.rollup.raw[0] * row.rollup.split_ratio / prior.raw[3])
        error = abs(raw_gap**2 - row.rv.overnight_sq)
        assert error <= 1e-15, (symbol, day, error)
        errors.append(error)
    return len(errors), max(errors, default=0.0)


def test_real_exact_truncation_and_split_vintages(real_catalogs, real_observations):
    intraday, daily = real_catalogs
    _, splits = p2.load_daily_audit(daily, symbols=REAL_SYMBOLS)
    assert np.any((splits["symbol"] == "NVDA") & splits["safe_to_apply"])
    full = {symbol: p2.build_intraday_features(real_observations[symbol]) for symbol in REAL_SYMBOLS}
    assert full["SIVB"].dates[-1] == date(2023, 3, 9)
    assert not full["GGAL"].admitted.all()
    for symbol in REAL_SYMBOLS:
        _assert_factors(real_observations[symbol], splits, symbol)

    for cut in REAL_CUTS:
        prefix_inputs = p2.load_intraday_observations(intraday, symbols=REAL_SYMBOLS, through=cut)
        _, visible_splits = p2.load_daily_audit(daily, symbols=REAL_SYMBOLS, through=cut)
        for symbol in REAL_SYMBOLS:
            _assert_factors(prefix_inputs[symbol], visible_splits, symbol)
            prefix = p2.build_intraday_features(prefix_inputs[symbol])
            entire = full[symbol]
            n = entire.dates.index(cut) + 1
            assert prefix.dates == entire.dates[:n]
            assert prefix.session_close_utc_s == entire.session_close_utc_s[:n]
            np.testing.assert_array_equal(prefix.admitted, entire.admitted[:n])
            for field in ("c_c", "atr14_var_proxy", "rw21_rv", "rs_pos", "rs_neg", "rv_intraday",
                          "overnight_sq", "rv_total", "r_rth", "r_on", "r_cc"):
                _array_bits_equal(getattr(prefix, field), getattr(entire, field)[:n])
            for h, target in prefix.targets.items():
                resolved = n - h
                reference = entire.targets[h]
                _array_bits_equal(target.variance[:resolved], reference.variance[:resolved])
                np.testing.assert_array_equal(target.valid[:resolved], reference.valid[:resolved])
                np.testing.assert_array_equal(target.label_end_idx[:resolved], reference.label_end_idx[:resolved])
                assert target.reason[:resolved] == reference.reason[:resolved]
                assert target.reason[resolved:] == ("CENSORED_BOUNDARY_CUTOFF",) * h
                assert np.isnan(target.variance[resolved:]).all()


def test_real_reconciliation_and_censoring_summary(real_catalogs, real_observations):
    ohlcv, splits = p2.load_daily_audit(real_catalogs[1])
    days = ohlcv["trade_date"].astype("datetime64[D]").astype(date)
    close_cut_rows = (days == p2.MAX_TRADE_DATE) & (ohlcv["availability_status"] == "NEXT_SESSION_BEYOND_PIT_CUTOFF")
    assert np.count_nonzero(close_cut_rows) == 45
    daily_keys = set(zip(ohlcv["symbol"], days))
    input_index = {(symbol, row.trade_date): row.rollup for symbol, rows in real_observations.items() for row in rows}
    assert daily_keys == input_index.keys()
    assert len(daily_keys) == len(days)
    discrepancies = []
    for i, (symbol, day) in enumerate(zip(ohlcv["symbol"], days)):
        rolled = input_index[symbol, day]
        exact = tuple(ohlcv[key][i] for key in p2.OHLCV[:4])
        if (rolled.raw[:4] != exact or rolled.n_source_minutes != ohlcv["bar_count"][i]
                or not math.isclose(rolled.raw[4], ohlcv["volume"][i], rel_tol=1e-9, abs_tol=0.0)):
            discrepancies.append((symbol, day, rolled.raw, exact, rolled.n_source_minutes, ohlcv["bar_count"][i]))
    assert not discrepancies, discrepancies[:10]
    print(f"OHLCV matched={len(daily_keys)} discrepancies={len(discrepancies)} beyond_pit_cutoff=45")
    for symbol, rows in real_observations.items():
        _assert_factors(rows, splits, symbol)

    universes = p2.load_universes()
    print("mode universe observations admitted finite_total overnight RV_error ON_error H2(v,i,z,b) H5(v,i,z,b)")
    for mode in MODES:
        features = {symbol: p2.build_intraday_features(rows, admission=mode)
                    for symbol, rows in real_observations.items()}
        checks = {}
        for symbol, f in features.items():
            count = {row.trade_date: row.rollup.n_bars for row in real_observations[symbol] if row.rollup}
            bound = np.sqrt([count.get(day, 0) + 1 for day in f.dates])
            for lower, upper, indices in ((-1, 1, (3, 4)), (0, 1, (5, 6))):
                valid = f.c_c[:, indices]
                finite = valid[np.isfinite(valid)]
                assert np.all(finite >= lower - 1e-15) and np.all(finite <= upper + 1e-15), (mode, symbol)
            has_lev = np.isfinite(f.c_c[:, 7])
            assert np.all(f.c_c[has_lev, 7] >= -bound[has_lev] - 1e-15)
            assert np.all(f.c_c[has_lev, 7] <= 0)
            rv_err = np.abs((f.rs_pos + f.rs_neg - f.rv_intraday)[f.admitted])
            on = np.isfinite(f.r_on)
            on_err = np.abs((f.r_on ** 2 - f.overnight_sq)[on])
            assert np.all(rv_err <= 1e-15) and np.all(on_err <= 1e-15), (mode, symbol)
            checks[symbol] = (int(on.sum()), float(rv_err.max(initial=0.0)), float(on_err.max(initial=0.0)))

        if mode == "primary":
            all_overnights = {
                symbol: _check_catalog_overnights(rows, features[symbol].dates, symbol)
                for symbol, rows in real_observations.items()
            }
            for universe, symbols in universes.items():
                if symbols:
                    count = sum(all_overnights[s][0] for s in symbols)
                    maximum = max(all_overnights[s][1] for s in symbols)
                    print(f"overnight_all {universe} checked={count} max_error={maximum:.3g}")

        for universe, symbols in universes.items():
            if not symbols:
                print(f"{mode} {universe} DATA_UNAVAILABLE")
                continue
            sample = [features[s] for s in symbols]
            observed = sum(len(f.dates) for f in sample)
            admitted = sum(int(f.admitted.sum()) for f in sample)
            total = sum(int(np.isfinite(f.rv_total).sum()) for f in sample)
            on = sum(checks[s][0] for s in symbols)
            rv_max = max(checks[s][1] for s in symbols)
            on_max = max(checks[s][2] for s in symbols)
            target_counts = []
            for h in p2.HORIZONS:
                reasons = Counter(reason for f in sample for reason in f.targets[h].reason)
                assert sum(reasons.values()) == observed
                target_counts.append(tuple(reasons[key] for key in (
                    None, "CENSORED_INELIGIBLE_FUTURE_SESSION", "CENSORED_NONPOSITIVE_TARGET",
                    "CENSORED_BOUNDARY_CUTOFF",
                )))
            print(f"{mode} {universe} {observed} {admitted} {total} {on} {rv_max:.3g} {on_max:.3g} "
                  f"{target_counts[0]} {target_counts[1]}")
