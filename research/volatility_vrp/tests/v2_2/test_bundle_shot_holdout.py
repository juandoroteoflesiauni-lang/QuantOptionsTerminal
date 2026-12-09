"""Frozen-seal, reference, prefix, and single-shot tests without a real holdout read."""

from dataclasses import fields, is_dataclass, replace
from datetime import date, timedelta
from hashlib import sha256
import json
import math
import os
from pathlib import Path
from types import SimpleNamespace

import duckdb
import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256
from validation_harness import inference
from validation_harness.manifest import ExperimentRegistry, SealedHoldoutAlreadyConsumedError
from volatility_vrp.v2_2 import bundle_shot_holdout as bundle


def _read_strict(path, *, lines=False):
    raw = path.read_bytes()
    assert b"\r" not in raw and raw.endswith(b"\n")
    parse = lambda content: json.loads(content, parse_constant=bundle.p3._reject_json_constant,
                                      object_pairs_hook=bundle.p3._unique_object)
    return [parse(line) for line in raw.splitlines()] if lines else parse(raw)


@pytest.fixture(scope="module")
def spec():
    return bundle.read_manifest()


@pytest.fixture(scope="module")
def oracle():
    return _read_strict(bundle.p5c.ROOT / "fixtures/v2_2_bundle_shot_reference.json")


def test_frozen_manifest(spec, tmp_path):
    assert spec["base_commit"] == "3e0741a3178a753567a78ae2cada776dc9fc9ca4"
    assert spec["holdout_access"] is True
    assert spec["sealed_holdout_window"] == bundle.SEALED_HOLDOUT_WINDOW
    copy = tmp_path / "prereg.yaml"
    copy.write_bytes(bundle.MANIFEST.read_bytes() + b"\n")
    with pytest.raises(ValueError, match="exact LF"):
        bundle.read_manifest(copy)


@pytest.mark.parametrize("leg", bundle.LEGS)
def test_verdict_truth_table(leg, oracle, spec):
    fixture = oracle["verdicts"][leg]
    guards = dict(P=True, F=False, U=None)
    for a, b, guard, vol, expected in fixture["truth"]:
        assert bundle.promotion_verdict(
            leg, [fixture["cells"][a], fixture["cells"][b]], guards[guard], spec,
            "PROMOTE_VOL_FORECAST" if vol else "MIXED_VOL_FORECAST",
        ) == expected, (a, b, guard, vol)


def test_guardrail_thresholds(spec):
    good = {"in_mcs": True, "strict_atr_win": True}
    ties = good | {"strict_atr_win": False}
    required = spec["guardrails"]
    assert bundle.guardrail_pass((good, good, ties, ties), required)
    assert bundle.guardrail_pass((good, ties, ties, ties), required) is False
    assert bundle.guardrail_pass((good, good, ties, ties | {"in_mcs": False}), required) is False
    assert bundle.guardrail_pass((good, good, ties, ties | {"in_mcs": None}), required) is None


def test_tail_and_economic_oracles(oracle, spec):
    for inputs, expected in oracle["tails"]:
        assert bundle.tail_calibration_gate(*inputs, spec["cones"]["tail_calibration_gate"]) is expected
    for inputs, expected in oracle["swaps"]:
        forecast, actual, strike, regime, cost, wham = inputs
        position, net = bundle.vega_notional_var_swap(
            np.asarray(forecast, dtype=float), np.asarray(actual, dtype=float), strike, regime,
            "VRP_SHORT_GATED", cost, wham,
        )
        np.testing.assert_allclose([position, net], np.asarray(expected, dtype=float),
                                   atol=1e-9, rtol=0, equal_nan=True)
        if regime == "STRESS_INVERTED":
            assert not np.signbit(position) and not np.signbit(net)
    for case in (oracle["buffer"], oracle["buffer_12"]):
        forecasts, returns, cost, delta = case["inputs"]
        inputs = [np.asarray(x, dtype=float) for x in (forecasts, returns)]
        for array in inputs:
            array.setflags(write=False)
        sleeve = bundle.vol_targeting_buffered(*inputs, cost, delta)
        for key, expected in case["expected"].items():
            np.testing.assert_allclose(sleeve[key], np.asarray(expected, dtype=float), atol=1e-9, rtol=0)
    forecast, _, _, delta = oracle["buffer_12"]["inputs"]
    previous, desired = [.10 / (math.sqrt(252) * math.sqrt(x)) for x in forecast[:2]]
    assert desired > previous and desired - previous == delta * previous
    assert oracle["buffer_12"]["expected"]["weight"][0] == oracle["buffer_12"]["expected"]["weight"][1]


def test_joint_rw_ignores_unusable_column(oracle, monkeypatch):
    ref = oracle["rw"]
    matrix = np.asarray(ref["table"], dtype=float)
    matrix.setflags(write=False)
    retained, names = bundle.joint_alignment(matrix, ref["names"], ref["usable"])
    np.testing.assert_array_equal(retained, ref["complete"])
    monkeypatch.setattr(inference, "whole_date_stationary_bootstrap",
                        lambda *args, **kwargs: SimpleNamespace(indices=np.asarray(ref["paths"]), effective_block_len=5))
    observed = bundle.romano_wolf_stepdown_pvals(retained, names=names, seed=20261124, n_boot=len(ref["paths"]))
    assert observed.adjusted_p_values == pytest.approx(ref["p_adjusted"], abs=1e-9, rel=0)


def test_joint_unavailable_horizon_preserves_other_cells(spec):
    horizon_rows, diffs = [], []
    for leg in bundle.LEGS:
        for h in bundle.HORIZONS:
            row = dict(leg=leg, horizon=h, rel_gain=.05, dm_p=.01, spa_p=.01, strict_margin=.02,
                       confirmatory_mcs_p=1., tail_calibration_gate=True, in_confirmatory_mcs=True,
                       guardrail_inputs_available=True)
            differential = np.sin(np.arange(126) / h) + .5
            differential[-h:] = np.nan
            if (leg, h) == ("bgk_eod", 5):
                row.update(dm_p=math.nan, rel_gain=math.nan)
                differential[:-h] = np.nan
            horizon_rows.append(row)
            diffs.append(differential)
    result = bundle._joint(horizon_rows, diffs, spec)
    assert result["K"] == 6 and result["common_dates"] == 121
    assert result["discarded"] == ("bgk_eod:H=5",)
    assert math.isnan(horizon_rows[3]["joint_rw_p"])
    assert horizon_rows[0]["joint_holm_p"] == pytest.approx(.06)
    assert all(math.isfinite(horizon_rows[i]["joint_rw_p"]) for i in (0, 1, 2, 4, 5))


def test_refits_restart_and_truncate_at_sealed_boundary():
    dates = bundle.p3._nyse_dates(bundle.EVAL_START, bundle.SEALED_HOLDOUT_END)
    split = dates.index(bundle.SEALED_HOLDOUT_START)
    assert len(dates) - split == 126
    full = list(bundle.refit_blocks(dates, 21))
    assert (split, split + 21) in full
    assert not any(first < split < last for first, last in full)
    for end in (60, 150, split - 11, split, split + 30):
        assert list(bundle.refit_blocks(dates[:end], 21)) == [
            (first, min(last, end)) for first, last in full if first < end
        ]


def _assert_exact(actual, expected):
    if isinstance(actual, np.ndarray):
        np.testing.assert_array_equal(actual, expected)
        if actual.dtype == expected.dtype == np.dtype("float64"):
            use = np.isfinite(actual)
            np.testing.assert_array_equal(actual[use].view("uint64"), expected[use].view("uint64"))
    elif is_dataclass(actual):
        assert type(actual) is type(expected)
        for field in fields(actual):
            _assert_exact(getattr(actual, field.name), getattr(expected, field.name))
    elif isinstance(actual, dict):
        assert actual.keys() == expected.keys()
        for key, value in actual.items():
            _assert_exact(value, expected[key])
    elif isinstance(actual, (tuple, list)):
        for a, b in zip(actual, expected, strict=True):
            _assert_exact(a, b)
    elif isinstance(actual, (float, np.floating)) and math.isnan(actual):
        assert math.isnan(expected)
    else:
        assert actual == expected


def test_cutoff_real_bitwise_parity():
    catalogs = [Path(os.environ[name]).resolve(strict=True) for name in ("V2_1_INTRADAY_CATALOG", "V2_1_DAILY_CATALOG")]
    universe = bundle.intraday.load_universes()
    symbols = (*universe["US_FULL"], *universe["ADR_DUAL"])
    cutoff = date(2026, 5, 27)
    data, extrema, snapshots = bundle._load_holdout_sources(*catalogs, symbols, through=cutoff)
    legacy_data, legacy_snapshots = bundle.p3._load_sealed_inputs(*catalogs, symbols, through=cutoff)
    _assert_exact(data, legacy_data)
    _assert_exact(snapshots, legacy_snapshots)
    current = bundle.build_panel(data, snapshots, cutoff, "primary")
    legacy = bundle.p3.build_panel(legacy_data, legacy_snapshots, cutoff, "primary")
    quarantined = np.isfinite(legacy.orats["contango"]) & (np.abs(legacy.orats["contango"]) > 1e6)
    raw_quarantined = {key for key, row in snapshots.summaries.items() if abs(row.contango) > 1e6}
    assert len(raw_quarantined) == 5
    sanitized = bundle._sanitize_snapshots(snapshots)
    assert all(math.isnan(sanitized.summaries[key].contango) for key in raw_quarantined)
    excluded = ("VMW", date(2023, 11, 22))
    assert excluded in raw_quarantined and all(row.trade_date != excluded[1] for row in data[excluded[0]])
    affected = {(current.symbols[j], current.dates[i]) for i, j in zip(*np.where(quarantined), strict=True)}
    assert affected == raw_quarantined - {excluded}
    assert np.isnan(current.orats["contango"][quarantined]).all()
    for field in fields(current):
        a, b = getattr(current, field.name), getattr(legacy, field.name)
        if field.name == "features":
            for name, matrix in a.items():
                other = b[name].copy()
                columns = bundle.p3._DESIGNS[name][1] if name in bundle.p3._DESIGNS else ()
                if "asinh_contango" in columns:
                    other[..., 9 + columns.index("asinh_contango")][quarantined] = np.nan
                _assert_exact(matrix, other)
        elif field.name == "orats":
            for name, matrix in a.items():
                other = b[name].copy()
                if name in {"contango", "asinh_contango"}:
                    other[quarantined] = np.nan
                _assert_exact(matrix, other)
        else:
            _assert_exact(a, b)
    old_extrema = bundle.p5a.load_session_extrema(catalogs[0], symbols, through=cutoff)
    _assert_exact(extrema, old_extrema)
    _assert_exact(bundle.build_excursion_targets(current.dates, data, extrema),
                  bundle.p5a.build_excursion_targets(legacy.dates, legacy_data, old_extrema))


def _paths(tmp_path):
    return dict(report_path=tmp_path / "report.json", ledger_path=tmp_path / "ledger.jsonl",
                lock_jsonl_path=tmp_path / "locks.jsonl", registry_path=tmp_path / "registry.duckdb")


def _assert_registry(connection, *, status):
    assert connection.execute("SELECT count(*) FROM symbol_domain_holdout_locks").fetchone() == (112,)
    assert connection.execute("SELECT count(*) FROM holdout_locks").fetchone() == (10,)
    assert connection.execute("SELECT status, used_sealed_holdout, count(*) FROM trials GROUP BY ALL ORDER BY 1").fetchall() == [
        ("ABORTED", 1, 10), (status, 0, 10),
    ]


def test_failed_shot_is_prelocked_before_loader_and_refuses_retry(tmp_path, monkeypatch, spec, catalog_pair):
    paths = _paths(tmp_path)
    calls = []

    def fail(*args, **kwargs):
        calls.append(args)
        assert kwargs["prelock"] is bundle._PRELOCKED
        locks = _read_strict(paths["lock_jsonl_path"], lines=True)
        assert len(locks) == 122
        assert args[-1] == bundle.SEALED_HOLDOUT_END
        raise RuntimeError("synthetic source failure")

    monkeypatch.setattr(bundle, "read_manifest", lambda path: spec)
    monkeypatch.setattr(bundle, "_load_holdout_sources", fail)
    with pytest.raises(RuntimeError, match="synthetic source failure"):
        bundle.run_holdout(*catalog_pair, **paths)
    with duckdb.connect(str(paths["registry_path"]), read_only=True) as registry:
        _assert_registry(registry, status="ERROR")
    with pytest.raises(FileExistsError):
        bundle.run_holdout(*catalog_pair, **paths)
    alternate = paths | {"lock_jsonl_path": tmp_path / "other.jsonl"}
    with pytest.raises(FileExistsError, match="registry.duckdb"):
        bundle.run_holdout(*catalog_pair, **alternate)
    assert len(calls) == 1 and not alternate["lock_jsonl_path"].exists()


@pytest.mark.parametrize("conflict_kind", ("manifest", "symbol_domain"))
def test_one_existing_lock_blocks_the_whole_transaction(tmp_path, monkeypatch, spec, conflict_kind):
    paths = _paths(tmp_path)
    stamp = "2026-11-25T00:00:00+00:00"
    manifest = next(bundle._manifests(spec, stamp))
    with ExperimentRegistry(paths["registry_path"], backend="duckdb") as registry:
        if conflict_kind == "manifest":
            registry.record_trial(manifest, trial_id="prior", status="ABORTED", used_sealed_holdout=True)
        else:
            registry._execute("""
                CREATE TABLE symbol_domain_holdout_locks AS
                SELECT 'SPY' AS symbol, 'VOL_FORECAST' AS domain, ? AS holdout_window,
                       'prior' AS experiment_id, ? AS locked_at_utc
            """, (bundle.SEALED_HOLDOUT_WINDOW, stamp))
    monkeypatch.setattr(bundle, "read_manifest", lambda path: spec)
    monkeypatch.setattr(bundle, "_load_holdout_sources", lambda *args, **kwargs: pytest.fail("catalog opened despite conflict"))
    original = sha256(paths["registry_path"].read_bytes()).hexdigest()
    with pytest.raises(FileExistsError, match="registry.duckdb"):
        bundle.run_holdout("mock-intraday", "mock-orats", **paths)
    assert sha256(paths["registry_path"].read_bytes()).hexdigest() == original
    universe = bundle.intraday.load_universes()
    symbols = (*universe["US_FULL"], *universe["ADR_DUAL"])
    with ExperimentRegistry(paths["registry_path"], backend="duckdb") as registry:
        with pytest.raises(SealedHoldoutAlreadyConsumedError):
            bundle._prelock(registry, tuple(bundle._manifests(spec, stamp)), symbols, stamp)
        assert registry._execute("SELECT count(*) FROM holdout_locks").fetchone() == (
            (1,) if conflict_kind == "manifest" else (0,)
        )
    assert not paths["lock_jsonl_path"].exists()


def test_real_outputs_read_only(monkeypatch):
    if not bundle.REPORT.exists():
        assert not bundle.LEDGER.exists() and not bundle.LOCK.exists()
        return
    report = _read_strict(bundle.REPORT)
    ledger = _read_strict(bundle.LEDGER, lines=True)
    locks = _read_strict(bundle.LOCK, lines=True)
    digest = report.pop("report_sha256")
    assert digest == compute_report_sha256(report)
    assert all(row["report_sha256"] == digest for row in ledger)
    assert report["holdout_access"] is True and report["manifest_sha256"] == bundle.MANIFEST_SHA256
    assert len(report["holdout_dates"]) == 126
    assert report["max_loaded_trade_date"] <= bundle.SEALED_HOLDOUT_END.isoformat()
    symbol = {(row["symbol"], row["domain"]) for row in locks if row["kind"] == "symbol_domain"}
    manifest = {(row["universe"], row["domain"]) for row in locks if row["kind"] == "manifest"}
    assert len(locks) == 122 and len(symbol) == 112 and len(manifest) == 10
    assert {d for _, d in symbol | manifest} == set(bundle.DOMAINS)
    assert report["holdout_lock_sha256"] == sha256(bundle.LOCK.read_bytes()).hexdigest()
    monkeypatch.setattr(bundle, "_load_holdout_sources", lambda *args, **kwargs: pytest.fail("second shot touched a catalog"))
    with pytest.raises(FileExistsError):
        bundle.run_holdout("unreachable-intraday", "unreachable-orats")
    with duckdb.connect(str(bundle.REGISTRY), read_only=True) as registry:
        status = "PASSED" if any(v.startswith("PROMOTE_") for v in report["verdicts"].values()) else "FAILED"
        _assert_registry(registry, status=status)


def test_future_through_rejected_before_catalog_open(monkeypatch):
    monkeypatch.setattr(bundle.duckdb, "connect", lambda *args, **kw: pytest.fail("opened the data catalog"))
    with pytest.raises(HoldoutBarrierBreachError, match="exceeds"):
        bundle._load_holdout_sources("unreachable", "unreachable", ("SPY",), date(2026, 11, 25))
    with pytest.raises(HoldoutBarrierBreachError, match="durable prelock"):
        bundle._load_holdout_sources("unreachable", "unreachable", ("SPY",), bundle.SEALED_HOLDOUT_END)


def test_prelock_rolls_back_all_new_locks(tmp_path, spec, monkeypatch):
    registry_path = tmp_path / "interrupted.duckdb"
    timestamp = "2026-11-25T00:00:00+00:00"
    universe = bundle.intraday.load_universes()
    symbols = (*universe["US_FULL"], *universe["ADR_DUAL"])
    manifests = tuple(bundle._manifests(spec, timestamp))
    with ExperimentRegistry(registry_path, backend="duckdb") as registry:
        original = registry.record_trial

        def interrupt(manifest, **kwargs):
            if manifest is manifests[4]:
                raise RuntimeError("interrupted prelock")
            return original(manifest, **kwargs)

        monkeypatch.setattr(registry, "record_trial", interrupt)
        with pytest.raises(RuntimeError, match="interrupted prelock"):
            bundle._prelock(registry, manifests, symbols, timestamp)
        for table in ("holdout_locks", "manifests", "trials"):
            assert registry._execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
        assert registry._execute("""
            SELECT count(*) FROM information_schema.tables WHERE table_name = 'symbol_domain_holdout_locks'
        """).fetchone() == (0,)


def test_full_synthetic_metrics_before_market_access(spec, monkeypatch):
    dates = bundle.p3._nyse_dates(date(2025, 12, 1), bundle.SEALED_HOLDOUT_END)
    monkeypatch.setattr(bundle, "EVAL_START", dates[45])
    symbols = ("SPY", "QQQ", "IWM", "AAPL", "BABA")
    universe = dict(SPY=("SPY",), QQQ=("QQQ",), US_INDEX=symbols[:3], US_FULL=symbols[:4], ADR_DUAL=symbols[4:])
    t = np.arange(len(dates))[:, None]
    j = np.arange(len(symbols))[None, :]
    close_changes = .012 * np.sin(t * .51 + j) + .007 * np.cos(t * .85 - j)
    variance = .00004 + close_changes**2
    atr, rw = variance * (1 + .15 * np.sin(.2*t)), variance * (1 + .1*np.cos(.15*t))
    features = {name: np.stack((np.log(variance), np.log(rw), np.log(atr), *(
        np.cos(t * (k + phase) / 17 + j / 3) for k in range(1, 7)
    )), axis=-1) for name, phase in ((bundle.CC, .1), (bundle.HEXP, .8))}
    target, ends, paths = {}, {}, {}
    for h in bundle.HORIZONS:
        relative = np.stack([np.cumsum(close_changes[k+1:k+h+1], axis=0) for k in range(len(dates)-h)])
        final = np.full(variance.shape, np.nan)
        high, low = final.copy(), final.copy()
        final[:-h], high[:-h], low[:-h] = relative[:, -1], relative.max(axis=1), relative.min(axis=1)
        ends[h] = np.broadcast_to(t + h, variance.shape).copy()
        ends[h][-h:] = -1
        target[h] = np.full_like(variance, np.nan)
        target[h][:-h] = np.mean([variance[k:k+len(dates)-h] for k in range(1, h + 1)], axis=0)
        paths[h] = bundle.p5a.ExcursionTargets(
            symbols, final, high, low, high, low, high + .002, low - .002,
            np.isfinite(final), ends[h], np.full(len(dates), h * 78),
        )
    premium = np.sin(t / 13 + j / 4)
    orats_panel = dict(log_vrp_20d=premium, contango=premium * .1, wham_iv_d5_252=np.full_like(variance, .26))
    panel = bundle.p3.Panel(dates, symbols, features, variance, close_changes, atr, rw, target, ends,
                           orats_panel, np.ones_like(variance, dtype=bool))
    cores, summaries = {}, {}
    for i, day in enumerate(dates[1:], 1):
        for ticker in symbols:
            cores[ticker, day] = bundle.orats.CoreSnapshot(dates[i-1], .22, .23, .21, .22)
            summaries[ticker, day] = bundle.orats.SummarySnapshot(dates[i-1], .02*math.sin(i), .001*i, .15)
    monkeypatch.setattr(bundle, "build_panel", lambda *args: panel)
    monkeypatch.setattr(bundle, "build_excursion_targets", lambda *args, **kw: paths)
    options = spec | {"inference": spec["inference"] | {"bootstrap_reps": 50}}
    report = bundle._summarize({}, {}, bundle.orats.OratsSnapshots(cores, summaries, {}), universe, options)
    calendar_split = dates.index(bundle.SEALED_HOLDOUT_START)
    h = 5
    for matrix in (variance, atr, rw, target[h], ends[h], *features.values()):
        matrix.setflags(write=False)
    full, _ = bundle.walk_forward(panel, bundle.orats.OratsSnapshots(cores, summaries, {}), universe, h, options)
    for end in (93, 111, calendar_split, calendar_split + 20, calendar_split + 44):
        before_end = lambda table: {key: row for key, row in table.items() if key[1] < dates[end]}
        vintage = bundle.orats.OratsSnapshots(before_end(cores), before_end(summaries), {})
        remains = (ends[h][:end] < end) & (ends[h][:end] >= 0)
        prefix = replace(panel, dates=dates[:end], y={h: np.where(remains, target[h][:end], np.nan)},
                         label_end={h: np.where(remains, ends[h][:end], -1)},
                         variance=variance[:end], atr=atr[:end], rw=rw[:end],
                         features={name: matrix[:end] for name, matrix in features.items()})
        observed, _ = bundle.walk_forward(prefix, vintage, universe, h, options)
        for name, prediction in observed.items():
            _assert_exact(prediction, full[name][:end - 45])
    assert report["joint_inference"]["K"] == 6
    assert len(report["holdout_dates"]) == 126
    assert set(report["verdicts"]) == set(bundle.LEGS)
    for leg, rows in report["confirmatory"].items():
        assert [row["n_oos_dates"] for row in rows] == [124, 121], leg
        assert len(report["guardrails"][leg]) == 4
        assert report["diagnostics"]["5"]["cscv"][leg]["US_FULL"]["embargo"] == 5
    for h, diagnostics in report["diagnostics"].items():
        assert set(diagnostics["ablations"]) == {"vol_forecast", "cones", "daily_close", "hl_5m"}
        refits = diagnostics["refits"]
        assert any(row["refit_date"] == bundle.SEALED_HOLDOUT_START.isoformat() for row in refits), h
        assert all(row["max_label_end"] is None or row["max_label_end"] < row["refit_date"] for row in refits)


def test_joint_realigns_after_discarding_degenerate_contrast():
    matrix = [[1., 0.], [2., 0.], [3., 0.], [4., math.nan], [math.nan, 1.]]
    complete, names = bundle.joint_alignment(matrix, ("finite", "degenerate"), (True, True))
    assert names == ("finite",)
    np.testing.assert_array_equal(complete[:, 0], [1., 2., 3., 4.])



@pytest.fixture
def catalog_pair(tmp_path):
    intraday = tmp_path / "intraday.duckdb"
    orats = tmp_path / "orats.duckdb"
    days = bundle.p3._nyse_dates(bundle.SEALED_HOLDOUT_START, bundle.SEALED_HOLDOUT_END)
    with duckdb.connect(str(intraday)) as connection:
        connection.execute("""
            CREATE TABLE daily_rv_intraday AS
            SELECT symbol, day AS trade_date, day AS source_trade_date, day AS available_trade_date,
                   day AS effective_trade_date, 1::BIGINT AS effective_at_utc_s,
                   2::BIGINT AS session_close_utc_s, true AS pit_eligible, true AS is_quality_eligible,
                   true AS is_full_rth_session, false AS is_early_close, true AS is_overnight_eligible,
                   NULL::DOUBLE AS rv_5m_intraday, NULL::DOUBLE AS r_overnight_sq, NULL::DOUBLE AS rv_5m_total
            FROM unnest(?::DATE[]) days(day) CROSS JOIN (VALUES ('SPY'), ('QQQ')) symbols(symbol)
            """, [list(days)])
        connection.execute("""
            CREATE TABLE rth_5m AS
            SELECT *, NULL::INTEGER AS bucket_id, NULL::DOUBLE AS open, NULL::DOUBLE AS high,
                   NULL::DOUBLE AS low, NULL::DOUBLE AS close, NULL::DOUBLE AS volume, NULL::DOUBLE AS vw,
                   NULL::INTEGER AS n_source_minutes, NULL::VARCHAR AS split_status,
                   NULL::DOUBLE AS price_split_factor, NULL::DOUBLE AS split_ratio_on_trade_date
            FROM daily_rv_intraday
            """)
    with duckdb.connect(str(orats)) as connection:
        connection.execute("""
            CREATE TABLE orats_cores AS
            WITH sessions AS (SELECT unnest(?::DATE[]) AS trade_date, unnest(?::DATE[]) AS effective_trade_date)
            SELECT symbol, trade_date, trade_date AS source_trade_date, trade_date AS available_trade_date,
                   effective_trade_date, true AS pit_eligible, true AS is_quality_eligible,
                   'AVAILABLE' AS availability_status, 'NEXT_SESSION_OPEN' AS availability_timing,
                   NULL::BIGINT AS source_quote_ts_utc_s
            FROM sessions CROSS JOIN (VALUES ('SPY'), ('QQQ')) symbols(symbol)
            """, [[bundle.CUTOFF, *days[:-1]], list(days)])
        for table in ("orats_summaries", "orats_wham"):
            connection.execute(f"CREATE TABLE {table} AS SELECT * FROM orats_cores")
        payload_fields = {
            "orats_cores": ("or_iv_xern_20d_dec", "iv_30d_dec", "ex_ern_iv_30d_dec", "or_hv_5d_dec"),
            "orats_summaries": ("contango", "r_slp_30", "skewing"),
            "orats_wham": ("iv_d5", "ivExMacro_d5", "hv_d5", "impliedVsRealized_d5", "contango10d"),
        }
        for table, columns in payload_fields.items():
            for column in columns:
                connection.execute(f"ALTER TABLE {table} ADD COLUMN {column} DOUBLE")
        connection.execute("ALTER TABLE orats_wham ADD COLUMN wham_quote_ts_et TIMESTAMPTZ")
        connection.execute("ALTER TABLE orats_wham ADD COLUMN hv_as_of DATE")
    return intraday, orats


@pytest.mark.parametrize(
    ("scenario", "error", "message"),
    [("truncated", ValueError, "lacks 126"),
     ("missing", FileNotFoundError, "Preflight requires"),
     ("one_orats_session", ValueError, "lacks 125"),
     ("missing_qqq_summary", ValueError, "orats_summaries: QQQ lacks 1 of 126"),
     ("same_catalog", ValueError, "distinct intraday and ORATS"),
     ("missing_payload_schema", ValueError, "orats_wham is missing required columns: iv_d5"),
     ("dangling_symlink", FileExistsError, "report.json"),
     ("output_collision", ValueError, "distinct files"),
     ("invalid_parent", FileExistsError, "not_a_directory")],
)
def test_preflight_failures_leave_no_outputs(tmp_path, monkeypatch, spec, catalog_pair, scenario, error, message):
    paths = _paths(tmp_path)
    intraday, orats = catalog_pair
    if scenario == "truncated":
        with duckdb.connect(str(intraday)) as connection:
            connection.execute("UPDATE daily_rv_intraday SET trade_date = ?", [bundle.CUTOFF])
    elif scenario == "missing":
        orats = tmp_path / "missing.duckdb"
    elif scenario == "one_orats_session":
        with duckdb.connect(str(orats)) as connection:
            connection.execute("DELETE FROM orats_cores WHERE effective_trade_date > ?", [bundle.SEALED_HOLDOUT_START])
    elif scenario == "missing_qqq_summary":
        with duckdb.connect(str(orats)) as connection:
            connection.execute("DELETE FROM orats_summaries WHERE effective_trade_date = ? AND symbol = 'QQQ'",
                               [bundle.SEALED_HOLDOUT_START])
    elif scenario == "same_catalog":
        orats = intraday
    elif scenario == "missing_payload_schema":
        with duckdb.connect(str(orats)) as connection:
            connection.execute("ALTER TABLE orats_wham DROP COLUMN iv_d5")
    elif scenario == "dangling_symlink":
        try:
            paths["report_path"].symlink_to(tmp_path / "absent.json")
        except OSError as exc:
            if getattr(exc, "winerror", None) != 1314:
                raise
            original = Path.is_symlink
            monkeypatch.setattr(Path, "is_symlink", lambda path: path == paths["report_path"] or original(path))
    elif scenario == "output_collision":
        paths["ledger_path"] = tmp_path / "unused" / ".." / "report.json"
    elif scenario == "invalid_parent":
        parent = tmp_path / "not_a_directory"
        parent.touch()
        paths["ledger_path"] = parent / "ledger.jsonl"
    monkeypatch.setattr(bundle, "read_manifest", lambda path: spec)
    monkeypatch.setattr(bundle, "_prelock", lambda *args: pytest.fail("acquired locks before preflight"))
    monkeypatch.setattr(bundle, "_load_holdout_sources", lambda *args: pytest.fail("loaded market values in preflight"))
    with pytest.raises(error, match=message):
        bundle.run_holdout(intraday, orats, **paths)
    assert all(not path.exists() for path in paths.values())


def test_preflight_covers_calendar_with_metadata_only(catalog_pair):
    assert bundle._preflight_catalogs(*catalog_pair, bundle.intraday.load_universes()) == 126


def test_postload_coverage_requires_complete_rv_rollups_extrema_and_orats():
    days = sorted(bundle._sealed_sessions())
    universes = bundle.intraday.load_universes()
    data = {symbol: tuple(bundle.intraday.Observation(day, object(), object()) for day in days)
            for symbol in ("SPY", "QQQ")}
    extrema = {symbol: tuple(SimpleNamespace(trade_date=day) for day in days) for symbol in data}
    records = {(symbol, day): SimpleNamespace(source_trade_date=bundle.CUTOFF) for symbol in data for day in days}
    snapshots = bundle.orats.OratsSnapshots(records, records, {})
    bundle._require_coverage(data, extrema, snapshots, universes)
    assert bundle._latest_date({}, {}, snapshots) == (days[-1].isoformat(), days[-1].isoformat())
    assert bundle._latest_date({}, extrema, bundle.orats.OratsSnapshots({}, {}, {})) == (days[-1].isoformat(), None)

    for missing in ("rv", "rollup"):
        rows = data["SPY"]
        broken = data | {"SPY": (replace(rows[0], **{missing: None}), *rows[1:])}
        with pytest.raises(ValueError, match="RV and rollup: SPY lacks 1"):
            bundle._require_coverage(broken, extrema, snapshots, universes)
    with pytest.raises(ValueError, match="extrema: QQQ lacks 126"):
        bundle._require_coverage(data, extrema | {"QQQ": ()}, snapshots, universes)
    incomplete = records.copy()
    del incomplete["QQQ", days[-1]]
    for field in ("cores", "summaries"):
        with pytest.raises(ValueError, match=f"{field}: QQQ lacks 1"):
            bundle._require_coverage(data, extrema, replace(snapshots, **{field: incomplete}), universes)


@pytest.mark.parametrize("split_status", ("SAFE_VERIFIED", "UNVERIFIED_SPLIT"))
def test_corporate_split_inside_sealed_window(split_status):
    before, split_day = bundle.CUTOFF, bundle.SEALED_HOLDOUT_START
    safe = split_status == "SAFE_VERIFIED"
    columns = {}
    for day, prices, factor, ratio, status in (
        (before, (100., 101., 99., 100., 100.), 1., 1., "NO_SPLIT"),
        (split_day, (50., 52., 49., 51., 200.), 2. if safe else 1., 2. if safe else math.nan, split_status),
    ):
        bounds = bundle.get_session_bounds(day)
        n = bounds.rth_minutes // 5
        day_columns = {
            "trade_date": np.repeat(np.datetime64(day), n),
            "effective_at_utc_s": bounds.rth_open_utc_s + 300 * np.arange(1, n + 1),
            "bucket_id": np.arange(n),
            "pit_eligible": np.ones(n, dtype=bool),
            "n_source_minutes": np.full(n, 5),
            "price_split_factor": np.full(n, factor),
            "split_ratio_on_trade_date": np.full(n, ratio),
            "split_status": np.repeat(status, n),
        }
        day_columns.update({name: np.repeat(x, n) for name, x in zip(bundle.intraday.OHLCV, prices, strict=True)})
        day_columns["open"][1:] = prices[3]
        for name, values in day_columns.items():
            columns.setdefault(name, []).append(values)
    bars = {name: np.concatenate(chunks) for name, chunks in columns.items()}
    for values in bars.values():
        values.setflags(write=False)
    extrema = bundle._session_extrema(bars, split_day)
    assert extrema[0].adj_close == 100.
    assert extrema[1].trade_date == split_day and extrema[1].full_grid
    if safe:
        assert (extrema[1].adj_close, extrema[1].adj_close_5m_min, extrema[1].adj_close_5m_max) == (102., 102., 102.)
        assert (extrema[1].adj_low_5m_min, extrema[1].adj_high_5m_max) == (98., 104.)
    else:
        assert all(math.isnan(value) for value in (extrema[1].adj_close, extrema[1].adj_high_5m_max, extrema[1].adj_low_5m_min))


def test_cone_tail_underestimate_orientation(oracle, monkeypatch, spec):
    ref = oracle["cone_tail"]
    quantiles = bundle.p5a.CONE_QUANTILES
    es_alphas = bundle.p5a.ES_ALPHAS
    coverage = {str(alpha): {"page_cusum": {"t_stat": ref["t_stat"], "p_underestimate": ref["p_deficit_hits"]}}
                for alpha in quantiles}
    tails = {f"{side}:{alpha}": {} for side in ("left", "right_reflected") for alpha in es_alphas}
    monkeypatch.setattr(bundle.p5c, "_cone_calibration", lambda *args: {"coverage": coverage, "tails": tails})
    cone = SimpleNamespace(quantiles=np.zeros((2, 1, len(quantiles))),
                           **{key: np.full((2, 1, len(es_alphas)), -1.)
                              for key in ("var_left", "es_left", "var_right_reflected", "es_right_reflected")})
    result = bundle._cone_calibration(np.zeros((2, 1)), cone, cone, 1, spec)
    for alpha in quantiles:
        page = result["coverage"][str(alpha)]["page_cusum"]
        assert page["p_excess_hits"] == pytest.approx(ref["p_excess_hits"], abs=1e-9)
        assert page["p_deficit_hits"] == pytest.approx(ref["p_deficit_hits"], abs=1e-9)
        if alpha == .5:
            assert page["p_tail_underestimate"] is None
        else:
            expected = ref["p_excess_hits"] if alpha < .5 else ref["p_deficit_hits"]
            assert page["p_tail_underestimate"] == pytest.approx(expected, abs=1e-9)


def test_swap_hac_preserves_gaps(oracle):
    ref = oracle["swap_statistics"]
    positions, net, horizon = ref["inputs"]
    positions, net = (np.asarray(values, dtype=float) for values in (positions, net))
    for array in (positions, net):
        array.setflags(write=False)
    result = bundle._swap_statistics(positions, net, horizon, "daily_1_over_H")
    assert result == pytest.approx(ref["expected"], abs=1e-9, rel=0)
    complete = np.isfinite(net).any(axis=1)
    compressed = bundle._swap_statistics(positions[complete], net[complete], horizon, "daily_1_over_H")
    assert result["hac_se"] != pytest.approx(compressed["hac_se"], abs=1e-9)


def test_wham_quarantine_precedes_single_scale(oracle):
    first = bundle.SEALED_HOLDOUT_START
    second = first + timedelta(days=1)
    snapshots = bundle.orats.OratsSnapshots({}, {}, {
        ("SPY", first): bundle.orats.WhamSnapshot(bundle.CUTOFF, .25, 1e6, .2, .1, .1),
        ("SPY", second): bundle.orats.WhamSnapshot(first, math.nextafter(1e6, math.inf), 0., .2, .1, .1),
    })
    features = SimpleNamespace(dates=(first, second), rv_total=np.ones(2))
    actual = bundle.orats.build_orats_features(features, bundle._sanitize_snapshots(snapshots), symbol="SPY")
    k = .25 * math.sqrt(252. / 365.)
    np.testing.assert_allclose(actual.wham_iv_d5_252, [k, math.nan], atol=1e-9, rtol=0)
    np.testing.assert_allclose(actual.wham_iv_exmacro_d5_252, [1e6 * math.sqrt(252. / 365.), math.nan],
                               atol=1e-9, rtol=0)
    inputs, expected = next(row for row in oracle["swaps"] if row[0][-1])
    forecast, realized, _, regime, cost, _ = inputs
    position, pnl = bundle.vega_notional_var_swap(forecast, realized, actual.wham_iv_d5_252[0], regime,
                                                  "VRP_SHORT_GATED", cost)
    np.testing.assert_allclose([position, pnl], expected, atol=1e-9, rtol=0)


def test_strict_json_and_ledger_provenance():
    cell = {"horizon": 5, "statistics": (np.float64(math.nan), np.inf, -np.inf, -0.0, np.int64(4))}
    raw = {"experiment_id": "synthetic", "manifest_sha256": "a" * 64, "holdout_access": True,
           "verdicts": dict.fromkeys(bundle.LEGS, "MIXED"),
           "confirmatory": {leg: [cell] for leg in bundle.LEGS}}
    clean = bundle.sanitize_strict_json(raw)
    clean["report_sha256"] = compute_report_sha256(clean)
    encoded = bundle._strict_bytes(clean)
    assert encoded.endswith(b"\n") and b"\r" not in encoded
    assert json.loads(encoded) == clean
    assert math.isnan(cell["statistics"][0])
    expected = b'{"horizon":5,"statistics":[null,null,null,0.0,4]}'
    lines = [json.loads(bundle._strict_bytes(row)) for row in bundle._output_ledger(clean)]
    assert len(lines) == 1 + 2 * len(bundle.LEGS)
    assert all(row["report_sha256"] == clean["report_sha256"] for row in lines)
    for row in (row for row in lines if row["event"] == "CONFIRMATORY_CELL"):
        assert row["results_sha256"] == sha256(expected).hexdigest()



def test_shared_lock_path_stops_second_registry_before_prelock(tmp_path, monkeypatch, spec, catalog_pair):
    original = _paths(tmp_path)
    second = original | {"registry_path": tmp_path / "other.duckdb", "report_path": tmp_path / "other.json"}
    actual_prelock = bundle._prelock

    def attempt_parallel_run(*args):
        with pytest.raises(FileExistsError, match="locks.jsonl"):
            bundle.run_holdout(*catalog_pair, **second)
        assert not second["registry_path"].exists()
        return actual_prelock(*args)

    monkeypatch.setattr(bundle, "read_manifest", lambda path: spec)
    monkeypatch.setattr(bundle, "_prelock", attempt_parallel_run)

    def stop_after_locks(*args, **kwargs):
        assert len(_read_strict(original["lock_jsonl_path"], lines=True)) == 122
        raise RuntimeError("stop before synthetic loader")

    monkeypatch.setattr(bundle, "_load_holdout_sources", stop_after_locks)
    with pytest.raises(RuntimeError, match="stop before synthetic loader"):
        bundle.run_holdout(*catalog_pair, **original)
