"""P5c stdlib parity, frozen provenance and real OOS prefix tests."""

from datetime import date
import hashlib
import json
import math
import os
from pathlib import Path

import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256
from volatility_vrp.v2_2 import fhs_bgk_oos_validation as gate


FIXTURE = gate.ROOT / "fixtures/v2_2_fhs_bgk_oos_reference.json"


def _read(path):
    def reject(value):
        raise ValueError(value)
    return json.loads(gate.p3._lf_bytes(path), parse_constant=reject, object_pairs_hook=gate.p3._unique_object)


@pytest.fixture(scope="module")
def fixture():
    return _read(FIXTURE)


def _array(values):
    result = np.asarray(values, dtype=float)
    result.setflags(write=False)
    return result


def _parity(actual, source):
    actual = np.asarray(actual, dtype=float)
    expected = np.asarray(source, dtype=float)
    np.testing.assert_array_equal(np.isnan(actual), np.isnan(expected))
    np.testing.assert_allclose(actual, expected, rtol=0.0, atol=1e-12, equal_nan=True)


def _bits(actual, expected):
    np.testing.assert_array_equal(actual.view(np.uint64), expected.view(np.uint64))


def test_all_verdict_boundaries(fixture):
    observed = set()
    for row in fixture["verdicts"]:
        outcome = gate.promotion_verdict(row["leg"], *row["args"])
        assert outcome == row["expected"], row
        observed.add(outcome)
    assert observed == {
        "PROMOTE_CONES_FHS", "PROMOTE_CONES_GAUSS_FALLBACK", "REJECT_CONES", "MIXED_CONES",
        "PROMOTE_BGK_EOD", "REJECT_BGK_EOD", "MIXED_BGK_EOD",
        "PROMOTE_FHS_TOUCH_INTRABAR", "REJECT_FHS_TOUCH_INTRABAR", "MIXED_FHS_TOUCH_INTRABAR",
    }


def test_buffer_reference_and_p3_exact_zero_buffer(fixture):
    for case in fixture["buffer"]:
        forecast, actual = _array(case["forecast"]), _array(case["actual"])
        result = gate.vol_targeting_buffered(forecast, actual, case["cost"], case["delta"])
        for name, target in case["expected"].items():
            _parity(result[name], target)
        if case["delta"] == 0.0:
            legacy = gate.p3.vol_targeting(forecast, actual, case["cost"])
            for key in legacy:
                np.testing.assert_allclose(result[key], legacy[key], rtol=0, atol=1e-15, equal_nan=True)


def test_swap_vega_notional_and_wham_conversion(fixture):
    for case in fixture["swap"]:
        f, y, k, regime, rule, cost, wham = case["args"]
        position, pnl = gate.vega_notional_var_swap(_array(f), _array(y), _array(k), regime, rule, cost, wham)
        _parity([position, pnl], case["expected"])


def test_z2_tail_and_hac_scaled_page_cusum(fixture):
    for case in fixture["calibration"]:
        result = gate.hac_calibration(_array(case["values"]), case["horizon"])
        for key, target in case["expected"].items():
            if target is None or key == "first_alarm_index":
                assert result[key] == target
            else:
                _parity(result[key], target)
        assert (result["p_underestimate"] < .5) == (result["mean"] < 0)
        assert not math.isclose(result["sigma_hac"], np.std(case["values"], ddof=1), abs_tol=1e-6)


def test_pilot_seals_and_reject_before_opening_duckdb(monkeypatch, tmp_path):
    spec, digest = gate.read_manifest()
    assert digest == hashlib.sha256(gate.MANIFEST.read_bytes()).hexdigest() == gate.MANIFEST_SHA256
    assert _read(gate.p5b.REPORT_PATH)["report_sha256"] == gate.PILOT_REPORT_SHA256
    ledger = gate.p3._lf_bytes(gate.p5b.LEDGER_PATH)
    assert ledger.count(b"\n") == 585 and hashlib.sha256(ledger).hexdigest() == gate.PILOT_LEDGER_SHA256
    monkeypatch.setattr(gate, "_load_sources", lambda *args, **kw: pytest.fail("Catalog opened before guards"))
    with pytest.raises(HoldoutBarrierBreachError):
        gate.load_observations("unused", "unused", ("SPY",), through=date(2026, 5, 28))
    tampered = tmp_path / "tampered.yaml"
    tampered.write_bytes(gate.MANIFEST.read_bytes()+b"\n")
    with pytest.raises(ValueError, match="pre-registration"):
        gate.run_oos("unused", "unused", manifest_path=tampered,
                     report_path=tmp_path / "report", ledger_path=tmp_path / "ledger")
    fake = tmp_path / "pilot.json"
    pilot = _read(gate.p5b.REPORT_PATH)
    pilot["oos_access"] = True
    fake.write_bytes((json.dumps(pilot, sort_keys=True, allow_nan=False)+"\n").encode())
    with pytest.raises(ValueError, match="pilot report seal"):
        gate.read_manifest(pilot_report=fake)
    fake = tmp_path / "pilot.jsonl"
    fake.write_bytes(ledger+b"\n")
    with pytest.raises(ValueError, match="pilot ledger seal"):
        gate.read_manifest(pilot_ledger=fake)
    assert spec["holdout_access"] is False


@pytest.fixture(scope="module")
def catalogs():
    paths = tuple(Path(os.environ[name]).resolve(strict=True) for name in ("V2_1_INTRADAY_CATALOG", "V2_1_DAILY_CATALOG"))
    return paths


def _prefix_products(catalogs, through):
    s = ("SPY", "QQQ", "NVDA", "GGAL")
    data, extrema, snapshots = gate.load_observations(*catalogs, s, through=through)
    u = {"US_FULL": s[:3], "ADR_DUAL": s[3:]}
    panel = gate.p3.build_panel(data, snapshots, through, "primary")
    paths = gate.p5a.build_excursion_targets(panel.dates, data, extrema)
    start = panel.dates.index(gate.EVAL_START)
    oos = panel.dates.index(gate.OOS_START)
    pools = gate.p5b._pools(u, s)
    pre, available, strike = gate.earnings_and_strike(panel.dates, s, snapshots)
    regimes = gate.p3.vrp_regimes(panel.orats["log_vrp_20d"], panel.orats["contango"])
    by_model = {"pre_earnings": pre[start:], "earnings_available": available[start:]}
    for h in (2, 5):
        forecast, audit = gate.walk_forward(panel, u, h)
        assert all(entry["max_label_end"] is None or entry["max_label_end"] < entry["refit_date"] for entry in audit)
        legacy, _ = gate.p3.walk_forward(panel, u, h, primary=False)
        for model in gate.BACKBONES:
            _bits(forecast[model][oos-start:], legacy[model])
        sigma = {model: gate._sigma(f, h) for model, f in forecast.items()}
        by_model.update({(h, "sigma", model): v for model, v in sigma.items()})
        outcomes = gate.p5b._evaluation_slice(paths[h], start)
        cones = gate._cone_products(outcomes, sigma, pools, (f"{gate.CC_FULL}+{gate.FHS}",))
        cone = next(iter(cones.values()))
        by_model.update({(h, "cones", key): val for key, val in zip(cone._fields, cone, strict=True)})
        assert np.isfinite(cone.quantiles[oos-start, :3]).all()
        for monitor in ("daily_close", "hl_5m"):
            models = (f"{gate.CC_FULL}+{gate.DRIFT}", f"{gate.CC_FULL}+{gate.EXTREMA}")
            _, touches = gate._touch_products(outcomes, sigma, pools, h, monitor, gate.ATR, models)
            by_model.update({(h, monitor, key): val for key, val in touches.items()})
            assert all(np.isfinite(x[oos-start, :3]).all() for x in touches.values())
        following = np.concatenate((panel.close_log_returns[start+1:], np.full((1,len(s)), np.nan)))
        for model, f in forecast.items():
            for delta in (0.0, .12, .15):
                by_model[h, model, "weight", delta] = gate.vol_targeting_buffered(f, following, 4., delta)["weight"]
            for rule in ("VRP_SHORT_GATED","FORECAST_SIGNED","UNCONDITIONAL_SHORT"):
                by_model[h, model, rule] = gate.vega_notional_var_swap(
                    f, panel.y[h][start:], strike[start:], regimes[start:], rule, .02,
                )[0]
    return by_model


def test_real_walkforward_two_prefixes_and_p3_parity(catalogs):
    early = _prefix_products(catalogs, date(2023, 6, 30))
    later = _prefix_products(catalogs, date(2024, 6, 28))
    assert early.keys() == later.keys()
    for field, arr in early.items():
        base = later[field][:len(arr)]
        if arr.dtype == np.float64:
            _bits(arr, base)
        else:
            np.testing.assert_array_equal(arr, base)


def test_real_oos_artifacts_and_ledger_exclusive(monkeypatch):
    report = _read(gate.REPORT)
    digest = report.pop("report_sha256")
    assert digest == compute_report_sha256(report)
    for name in ("holdout_access",):
        assert report[name] is False
    assert report["oos_access"] is True and report["max_loaded_trade_date"] <= "2026-05-27"
    assert report["max_orats_effective_date"] <= "2026-05-27"
    assert report["manifest_sha256"] == gate.MANIFEST_SHA256
    assert report["pilot_ledger_sha256"] == gate.PILOT_LEDGER_SHA256
    assert hashlib.sha256(gate.p5b.LEDGER_PATH.read_bytes()).hexdigest() == gate.PILOT_LEDGER_SHA256
    assert report["pilot_report_sha256"] == gate.PILOT_REPORT_SHA256
    assert report["code_sha"] == gate._code_sha()
    assert report["data_sha256"] == compute_report_sha256(report["input_sha256"])
    assert len(report["primary"]) == 8 and report["economics"]["promotion_gate"] is False
    assert report["joint_fwer"]["n_aligned_dates"] == report["n_oos_calendar_dates"]
    assert set(report["verdicts"]) == set(gate.ENDPOINTS)
    rows = [json.loads(line) for line in gate.p3._lf_bytes(gate.LEDGER).splitlines()]
    assert len(rows) == 12 and rows[0]["event"] == "P5C_RUN"
    assert rows[0]["results_sha256"] == digest
    for event, primary in zip(rows[1:9], report["primary"], strict=True):
        assert event["event"] == "P5C_PRIMARY"
        assert event["results_sha256"] == compute_report_sha256(primary)
    for entry in rows[9:]:
        assert entry["event"] == "P5C_VERDICT" and entry["verdict"] == report["verdicts"][entry["leg"]]
    assert all(row["holdout_access"] is False and row["report_sha256"] == digest for row in rows)
    monkeypatch.setattr(gate, "_load_sources", lambda *args, **kw: pytest.fail("Existing artifacts were not exclusive"))
    with pytest.raises(FileExistsError):
        gate.run_oos("unused", "unused")
