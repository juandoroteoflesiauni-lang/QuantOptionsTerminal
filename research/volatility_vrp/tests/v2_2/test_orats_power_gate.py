from dataclasses import fields
from datetime import timedelta
from itertools import product
import json
import math
from pathlib import Path
from types import SimpleNamespace

import duckdb
import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.panel_hexp import training_log_level
from volatility_vrp.v2_1.qlike_exp_ridge import QlikeExpRidgeFit
from volatility_vrp.v2_2 import orats_power_gate as p2
from volatility_vrp.v2_2.orats_features import CoreSnapshot, OratsSnapshots, SummarySnapshot, WhamSnapshot


_ROOT = Path(__file__).resolve().parents[4]
_REFERENCE = _ROOT / "fixtures/v2_2_orats_power_gate_reference.json"
_FORBIDDEN = {"mean_delta", "mean_L_cand", "t_stat", "p_value", "dm_stat", "spa_p", "oos_loss"}
_MDE_FAMILIES = ("nom", "bonf2", "bonf4", "bonf8")
_ABSOLUTE_HAC_FIELDS = {"gamma_0", "omega", *(f"mde_abs_{family}" for family in _MDE_FAMILIES)}


@pytest.fixture(scope="module")
def reference():
    return json.loads(_REFERENCE.read_bytes())


def _readonly(values, dtype=float):
    array = np.asarray(values, dtype=dtype)
    array.setflags(write=False)
    return array


def _close(actual, expected, tolerance=1e-9):
    actual, expected = np.asarray(actual, dtype=float), np.asarray(expected, dtype=float)
    missing = np.isnan(expected)
    np.testing.assert_array_equal(np.isnan(actual), missing)
    nonzero = ~missing & (expected != 0)
    zero = expected == 0
    np.testing.assert_allclose(actual[nonzero], expected[nonzero], rtol=tolerance, atol=0)
    np.testing.assert_allclose(actual[zero], expected[zero], rtol=0, atol=tolerance)


def _parity(actual, expected):
    if isinstance(expected, dict):
        assert actual.keys() == expected.keys()
        for key, value in expected.items():
            _parity(actual[key], value)
    elif type(expected) is float:
        _close(actual, expected)
    elif expected is None and isinstance(actual, float):
        assert math.isnan(actual)
    else:
        assert actual == expected


def test_normalization_and_forecasts_against_stdlib(reference):
    case = reference["normalization"]
    inputs, expected = case["inputs"], case["expected"]
    x, y, train = _readonly(inputs["features"]), _readonly(inputs["target"]), _readonly(inputs["train"], bool)
    level, columns = inputs["log_level"], inputs["centered_cols"]
    _close(p2.center_orats_features(x, level, columns), expected["centered"])
    train_x, train_y = p2.normalize_orats_pool_training(x, y, train, level, columns)
    _close(train_x, expected["train_x"])
    _close(train_y, expected["train_y"])

    beta = np.zeros(14)
    beta[0], beta[10] = 0.2, 1.0
    fit = QlikeExpRidgeFit(beta, np.zeros(13), np.ones(13), iterations=0)
    forecast = p2.predict_orats_pool_rows(fit, _readonly(inputs["prediction_features"]), level, columns)
    _close(forecast, expected["prediction"])
    assert np.isnan(forecast[1:3]).all() and np.isfinite(forecast[[0, 3]]).all()
    assert p2.normalize_orats_pool_training(x, y, np.zeros_like(train), level, columns)[0].shape == (0, 13)


def test_risk_everywhere_scale_invariance_and_model_layout():
    rv = np.linspace(0.00005, 0.0002, 31)
    iv = np.linspace(0.15, 0.35, len(rv))
    dates = p2._nyse_dates(p2.PILOT_START, p2.PILOT_START + timedelta(days=60))[:len(rv)]
    terms = np.column_stack((np.linspace(-0.4, 0.8, len(rv)), np.sin(rv * 20), np.cos(rv * 20)))
    train = _readonly(np.ones(len(rv), dtype=bool), bool)

    def symbol(realized, implied):
        logs = np.log(realized[:, None] * np.array([1, 1.1, 0.8]))
        uncentered = np.column_stack((terms, terms[:, ::-1] + 1))
        base = _readonly(np.column_stack((logs, uncentered)))
        features = SimpleNamespace(ln_iv_xern_20d_daily=2 * np.log(implied) - np.log(252),
                                   asinh_contango=terms[:, 0], asinh_r_slp_30=terms[:, 1], asinh_skewing=terms[:, 2])
        designs = p2.design_orats_features({"Pool_HExp_C": base, "Pool_C_C": base}, features)
        assert len(designs) == 8
        for name, value in designs.items():
            width = {"C": 9, "IV": 10, "TERM": 11, "FULL": 13}[name.rsplit("_", 1)[-1]]
            assert value.shape == (len(rv), width)
            np.testing.assert_array_equal(value[:, :9], base)
            if width > 9:
                np.testing.assert_array_equal(value[:, 9], features.ln_iv_xern_20d_daily)
                np.testing.assert_array_equal(value[:, 10:], terms[:, :width - 10])
        level = training_log_level(dates, realized)
        x = designs["Pool_HExp_C_ORATS_FULL"]
        normalized, y = p2.normalize_orats_pool_training(_readonly(x), _readonly(realized), train, level, (0, 1, 2, 9))
        np.testing.assert_array_equal(normalized[:, 10:], terms)
        np.testing.assert_allclose(normalized[:, 9] - normalized[:, 2], x[:, 9] - x[:, 2], rtol=0, atol=1e-14)
        return normalized, y

    x1, y1 = symbol(rv, iv)
    x2, y2 = symbol(100 * rv, 10 * iv)
    np.testing.assert_allclose(x1, x2, rtol=0, atol=1e-12)
    np.testing.assert_allclose(y1, y2, rtol=0, atol=1e-12)


def test_paired_hac_and_verdict_ladder_against_stdlib(reference):
    verdicts = set()
    for case in reference["cells"]:
        inputs = dict(case["inputs"])
        inputs["base"], inputs["candidate"] = _readonly(inputs["base"]), _readonly(inputs["candidate"])
        actual = p2.paired_power_cell(**inputs)
        _parity(actual, case["expected"])
        verdicts.add(actual["hac"]["verdict"])
    assert verdicts == {"POWERED_B8", "POWERED_B4", "POWERED_B2", "NOMINAL_ONLY", "UNDERPOWERED",
                        "DESCRIPTIVE", "INVALID"}


def test_blinding_preserves_dimensionless_statistics_exactly(reference):
    inputs = dict(reference["cells"][1]["inputs"])
    inputs["base"], inputs["candidate"] = _readonly(inputs["base"]), _readonly(inputs["candidate"])
    fixed = p2.paired_power_cell(**inputs)
    incremental = p2.paired_power_cell(**inputs, blind_baseline=True)
    assert math.isfinite(fixed["mean_L_base"])
    expected = {**fixed, "mean_L_base": None}
    for kind in ("hac", "hac_auto"):
        assert all(math.isfinite(fixed[kind][field]) for field in _ABSOLUTE_HAC_FIELDS)
        expected[kind] = fixed[kind] | dict.fromkeys(_ABSOLUTE_HAC_FIELDS)
    assert incremental == expected


def test_pilot_vrp_summary_against_stdlib(reference):
    case = reference["summary"]
    inputs = {symbol: tuple(map(_readonly, arrays)) for symbol, arrays in case["inputs"].items()}
    _parity(p2.pilot_vrp_v2_summary(inputs, case["universes"]), case["expected"])


@pytest.fixture
def pilot_catalog(tmp_path):
    path = tmp_path / "pilot.duckdb"
    table = "daily_rv_intraday"
    fields = ("symbol VARCHAR", "trade_date DATE", "source_trade_date DATE", "available_trade_date DATE",
              "effective_trade_date DATE", "effective_at_utc_s BIGINT", "session_close_utc_s BIGINT",
              *(f"{name} DOUBLE" for name in intraday._TABLE_FIELDS[table]))
    with duckdb.connect(str(path)) as connection:
        connection.execute(f"CREATE TABLE {table} ({', '.join(fields)})")
        day, tomorrow, close = p2.PILOT_END, p2.PILOT_END + timedelta(days=1), p2._pilot_close()
        connection.executemany(f"INSERT INTO {table} VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 1, 0, 1, 1, 1, 2)", [
            ("SPY", day, day, day, day, close, close),
            ("SPY", tomorrow, day, day, day, close, close),
            ("SPY", day, day, day, tomorrow, close, close),
            ("SPY", day, tomorrow, day, day, close, close),
            ("SPY", day, day, tomorrow, day, close, close),
            ("SPY", day, day, day, day, close + 1, close + 1),
            ("SPY", day, None, day, day, close, close),
        ])
    return path


def test_intraday_sql_applies_pilot_cutoff_before_returning_rows(pilot_catalog):
    with duckdb.connect(str(pilot_catalog), read_only=True) as connection:
        schema = intraday._schema(connection, "daily_rv_intraday")
        columns = p2._read_pilot_columns(connection, "daily_rv_intraday", schema, "SPY", p2._pilot_close())
    assert columns["symbol"].tolist() == ["SPY"]
    for name in ("trade_date", "source_trade_date", "available_trade_date", "effective_trade_date"):
        assert columns[name].astype("datetime64[D]").tolist() == [p2.PILOT_END]


@pytest.mark.parametrize("field", ["trade_date", "source_trade_date", "available_trade_date", "effective_trade_date"])
@pytest.mark.parametrize("mode", ["missing", "varchar"])
def test_intraday_rejects_unverifiable_date_schema(pilot_catalog, field, mode):
    table = "daily_rv_intraday"
    with duckdb.connect(str(pilot_catalog)) as connection:
        if mode == "missing":
            connection.execute(f"ALTER TABLE {table} DROP COLUMN {field}")
        else:
            connection.execute(f"ALTER TABLE {table} ALTER COLUMN {field} SET DATA TYPE VARCHAR")
    with duckdb.connect(str(pilot_catalog), read_only=True) as connection:
        schema = intraday._schema(connection, table)
        with pytest.raises(HoldoutBarrierBreachError, match=rf"{table}\.{field} must be DATE"):
            p2._read_pilot_columns(connection, table, schema, "SPY", p2._pilot_close())


@pytest.mark.parametrize("field", ["trade_date", "effective_trade_date", "source_trade_date", "available_trade_date",
                                   "effective_at_utc_s"])
def test_intraday_runtime_guard_on_a_leaked_row(pilot_catalog, field):
    table, close = "daily_rv_intraday", p2._pilot_close()

    class LeakingConnection:
        def __init__(self, connection):
            self.connection = connection

        def execute(self, sql, params):
            self.connection.execute(sql, params)
            return self

        def fetchnumpy(self):
            columns = self.connection.fetchnumpy()
            value = close + 1 if field.endswith("_utc_s") else p2.PILOT_END + timedelta(days=1)
            columns[field] = np.array([value], dtype=columns[field].dtype)
            return columns

    with duckdb.connect(str(pilot_catalog), read_only=True) as connection:
        schema = intraday._schema(connection, table)
        with pytest.raises(HoldoutBarrierBreachError, match=field):
            p2._read_pilot_columns(LeakingConnection(connection), table, schema, "SPY", close)


@pytest.mark.parametrize("field", ["trade_date", "effective_trade_date", "source_trade_date", "available_trade_date"])
@pytest.mark.parametrize("masked", [False, True])
def test_intraday_runtime_rejects_missing_dates(field, masked):
    values = np.ma.array([p2.PILOT_END], dtype="datetime64[D]", mask=True) if masked else np.array(["NaT"], dtype="datetime64[D]")
    with pytest.raises(HoldoutBarrierBreachError, match=rf"{field} contains a missing DATE"):
        p2._guard_pilot_columns({field: values}, (field,), (), (), p2._pilot_close())


@pytest.mark.parametrize("later_field", ["source", "effective"])
def test_orats_runtime_guard_on_a_leaked_vintage(later_field):
    day, later = p2.PILOT_END, p2.PILOT_END + timedelta(days=1)
    source = later if later_field == "source" else day
    effective = later if later_field == "effective" else day
    snapshots = OratsSnapshots({("SPY", effective): CoreSnapshot(source, 0.2, 0.2, 0.2, 0.2)}, {}, {})
    with pytest.raises(HoldoutBarrierBreachError, match="pilot cutoff"):
        p2._guard_orats(snapshots)


def test_orats_sql_applies_the_same_pilot_cutoff(tmp_path):
    path = tmp_path / "orats.duckdb"
    end = p2.PILOT_END
    source, later = end - timedelta(days=1), end + timedelta(days=1)
    with duckdb.connect(str(path)) as connection:
        for table, snapshot in (("orats_cores", CoreSnapshot), ("orats_summaries", SummarySnapshot),
                                ("orats_wham", WhamSnapshot)):
            numeric = ", ".join(f"{field.name} DOUBLE" for field in fields(snapshot) if field.name != "source_trade_date")
            timing = "hv_as_of DATE, wham_quote_ts_et TIMESTAMPTZ" if table == "orats_wham" else "source_quote_ts_utc_s BIGINT"
            connection.execute(f"CREATE TABLE {table} (symbol VARCHAR, trade_date DATE, source_trade_date DATE, "
                               "available_trade_date DATE, effective_trade_date DATE, availability_status VARCHAR, "
                               "availability_timing VARCHAR, pit_eligible BOOLEAN, is_quality_eligible BOOLEAN, "
                               f"{timing}, {numeric})")
            connection.executemany(f"INSERT INTO {table} (symbol, trade_date, source_trade_date, available_trade_date, "
                                   "effective_trade_date, availability_status, availability_timing, pit_eligible, "
                                   "is_quality_eligible) VALUES ('SPY', ?, ?, ?, ?, 'AVAILABLE', 'NEXT_SESSION_OPEN', "
                                   "TRUE, TRUE)", [(source, source, end, end), (later, source, end, end),
                                                    (source, source, end, later)])
    result = p2.load_orats_snapshots(path, through=end, symbols=("SPY",))
    for table in (result.cores, result.summaries, result.wham):
        assert list(table) == [("SPY", end)]
    p2._guard_orats(result)


def test_pilot_refuses_to_overwrite_existing_artifact(tmp_path):
    report, ledger = tmp_path / "report.json", tmp_path / "ledger.jsonl"
    report.write_bytes(b"{}\n")
    with pytest.raises(FileExistsError, match="already exist"):
        p2.run_pilot("unused", "unused", report_path=report, ledger_path=ledger)
    assert report.read_bytes() == b"{}\n" and not ledger.exists()


def test_pilot_creates_ledger_in_a_new_directory(tmp_path, monkeypatch):
    report_path = tmp_path / "report.json"
    ledger_path = tmp_path / "new" / "nested" / "ledger.jsonl"
    monkeypatch.setattr(p2, "load_intraday_pilot", lambda *args: {})
    monkeypatch.setattr(p2, "load_orats_snapshots", lambda *args, **kwargs: OratsSnapshots({}, {}, {}))
    monkeypatch.setattr(p2, "_pilot_cells", lambda *args: ([], {}))
    report = p2.run_pilot("unused", "unused", report_path=report_path, ledger_path=ledger_path)
    event = _strict_json(ledger_path.read_bytes())
    assert event["event"] == "P2_RUN" and event["results_sha256"] == report["report_sha256"]


def _reject_unblinded(value):
    if isinstance(value, dict):
        assert not _FORBIDDEN.intersection(value)
        for key in ("oos_access", "holdout_access"):
            if key in value:
                assert value[key] is False
        for child in value.values():
            _reject_unblinded(child)
    elif isinstance(value, list):
        for child in value:
            _reject_unblinded(child)


def _strict_json(raw):
    def reject(constant):
        raise ValueError(f"Non-JSON numeric constant {constant}")
    return json.loads(raw, parse_constant=reject)


def test_real_incremental_cells_redact_loss_scale_and_keep_blind_statistics():
    report = _strict_json(p2.REPORT_PATH.read_bytes())
    _, *events = [_strict_json(line) for line in p2.LEDGER_PATH.read_bytes().splitlines()]
    incremental = [(cell, event) for cell, event in zip(report["cells"], events, strict=True)
                   if cell["baseline"] in {"Pool_HExp_C", "Pool_C_C"}]
    assert len(incremental) == 540
    for cell, event in incremental:
        assert cell["mean_L_base"] is None
        assert math.isfinite(cell["corr_losses"])
        for kind in ("hac", "hac_auto"):
            hac = cell[kind]
            assert all(hac[field] is None for field in _ABSOLUTE_HAC_FIELDS)
            assert all(math.isfinite(hac[field]) for field in ("n_eff", *(f"mde_rel_{f}" for f in _MDE_FAMILIES)))
        assert event["results_sha256"] == compute_report_sha256(cell)
        assert event["verdict"] == cell["hac"]["verdict"] != "INVALID"
        assert event["reason_code"] == cell["hac"]["reason_code"]
        assert not ({"mean_L_base", "hac", "hac_auto"} | _ABSOLUTE_HAC_FIELDS).intersection(event)


def test_real_reports_are_blind_sealed_complete_and_linked():
    report_bytes, ledger_bytes = p2.REPORT_PATH.read_bytes(), p2.LEDGER_PATH.read_bytes()
    assert all(raw.endswith(b"\n") and b"\r" not in raw for raw in (report_bytes, ledger_bytes))
    report = _strict_json(report_bytes)
    events = [_strict_json(line) for line in ledger_bytes.splitlines()]
    _reject_unblinded(report)
    _reject_unblinded(events)
    assert report["oos_access"] is report["holdout_access"] is False
    assert all(event["oos_access"] is event["holdout_access"] is False for event in events)
    checksum = report.pop("report_sha256")
    assert checksum == compute_report_sha256(report)
    assert report["data_sha256"] == compute_report_sha256(report["pilot_input_sha256"])
    assert set(report["pilot_input_sha256"]) == {"orats", "intraday"}
    assert all(len(report[key]) == 64 for key in ("manifest_sha256", "code_sha", "data_sha256"))
    assert report["code_sha"] == p2._code_sha()
    assert report["config"]["pilot"]["end"] == "2022-01-13"
    assert report["config"]["projection"]["T_oos_proj"] == {"2": 1070, "5": 1067}

    cells = report["cells"]
    assert len(cells) == 1980 and len(events) == 1981
    parent, *children = events
    assert parent["event"] == "P2_RUN" and parent["parent_trial_id"] is None
    assert parent["results_sha256"] == checksum and parent["n_cells"] == 1980
    assert len({event["trial_id"] for event in events}) == len(events)

    backbones = ("Pool_HExp_C", "Pool_C_C")
    pairs = {(name, baseline) for name in backbones for baseline in ("Pool_Log-HAR+Duan", "BaselineATR14")}
    pairs.update((f"{name}_ORATS_{suffix}", baseline) for name in backbones for suffix in ("IV", "TERM", "FULL")
                 for baseline in (name, "Pool_Log-HAR+Duan", "BaselineATR14"))
    universes = ("US_FULL", "SPY", "QQQ", "US_INDEX", "ADR_DUAL")
    identities = set()
    for cell, event in zip(cells, children, strict=True):
        assert event["event"] == "P2_CELL" and event["parent_trial_id"] == parent["trial_id"]
        assert event["results_sha256"] == compute_report_sha256(cell)
        assert event["verdict"] == cell["hac"]["verdict"] and event["reason_code"] == cell["hac"]["reason_code"]
        assert all(event[key] == report[key] for key in ("manifest_sha256", "code_sha", "data_sha256"))
        keys = ("admission", "horizon", "universe", "ridge_lambda", "model", "baseline")
        assert all(event[key] == cell[key] for key in keys)
        identities.add(tuple(cell[key] for key in keys))
        assert cell["hac"]["lag"] == cell["horizon"] - 1
        if cell["universe"] == "US_INDEX":
            assert cell["mre"] is None
        else:
            atr = cell["baseline"] == "BaselineATR14"
            expected = (0.035 if atr else 0.020) if cell["universe"] == "US_FULL" else (0.050 if atr else 0.035)
            assert cell["mre"] == expected
    assert identities == {(mode, h, u, ridge, model, baseline) for mode, h, u, ridge, (model, baseline) in product(
        ("primary", "full_minutes", "exclude_early_close"), (2, 5), universes, (0.01, 0.1, 1.0), pairs,
    )}
    mre = report["config"]["MRE_V2_2"]
    assert set(mre) == set(universes) and mre["US_INDEX"] is None
    assert all(all(values.values()) for name, values in mre.items() if name != "US_INDEX")
    summary = report["pilot_vrp_v2_summary"]
    assert set(summary) == set(universes)
    for row in summary.values():
        assert sum(stat["count"] for stat in row["regimes"].values()) == row["n_evaluated"]
        assert row["n_evaluated"] + row["n_unavailable"] == row["n_symbol_dates"]
        assert 0 <= row["n_evaluated"] <= row["n_finite_pairs"] <= row["n_finite_log_vrp_20d"] <= row["n_symbol_dates"]
        for stat in row["regimes"].values():
            assert stat["rate"] == (stat["count"] / row["n_evaluated"] if row["n_evaluated"] else None)
