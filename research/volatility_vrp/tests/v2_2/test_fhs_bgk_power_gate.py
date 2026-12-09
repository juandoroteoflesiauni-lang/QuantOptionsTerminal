"""Blind power reference parity, pilot isolation and persisted P5b provenance."""

from dataclasses import replace
from datetime import date, timedelta
import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError
from volatility_vrp.v2_2 import fhs_bgk as p5a
from volatility_vrp.v2_2 import fhs_bgk_power_gate as gate


ROOT = Path(__file__).resolve().parents[4]
FIXTURE = ROOT / "fixtures/v2_2_fhs_bgk_power_gate_reference.json"
FORBIDDEN = {"mean_L_cand", "mean_d", "t_stat", "p_value", "coverage", "touch_rate"}
REDACTED = ("mean_L_base", "gamma_0", "omega")


def _json_strict(raw):
    def reject(token):
        raise ValueError(f"JSON non-finite token: {token}")
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate JSON key")
        return result
    return json.loads(raw, parse_constant=reject, object_pairs_hook=unique)


def _lf_bytes(path):
    raw = path.read_bytes()
    assert raw.endswith(b"\n") and b"\r" not in raw
    return raw


def _digest(value):
    data = json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def _readonly(values):
    array = np.asarray(values, dtype=float)
    array.setflags(write=False)
    return array


def _reference(actual, expected):
    value, goal = np.asarray(actual, dtype=float), np.asarray(expected, dtype=float)
    assert value.shape == goal.shape
    np.testing.assert_array_equal(np.isnan(value), np.isnan(goal))
    zero = goal == 0.0
    nonzero = np.isfinite(goal) & ~zero
    np.testing.assert_allclose(value[zero], goal[zero], rtol=0.0, atol=1e-9)
    np.testing.assert_allclose(value[nonzero], goal[nonzero], rtol=1e-9, atol=0.0)


@pytest.fixture(scope="module")
def reference():
    return _json_strict(_lf_bytes(FIXTURE))


def test_hac_reference_grid_and_blind_redaction(reference):
    verdicts = set()
    for case in reference["hac"]:
        base, candidate = map(_readonly, (case["base"], case["candidate"]))
        actual = gate.hac_blind_power(base, candidate, horizon=case["horizon"], projected=case["projected"],
                                      mre=case["mre"], scale=case["scale"])
        expected = case["expected"]
        assert actual.keys() == expected.keys()
        for field, value in expected.items():
            if value is None or isinstance(value, (str, int)):
                assert actual[field] == value
            else:
                _reference(actual[field], value)
        assert not FORBIDDEN & actual.keys()
        verdicts.add(actual["verdict"])
    assert verdicts == {"POWERED_B8", "POWERED_B4", "POWERED_B2", "UNDERPOWERED", "NOT_EVALUABLE"}


@pytest.mark.parametrize(("parameter", "value", "error"), (
    ("horizon", 2.0, "horizon"),
    ("horizon", True, "horizon"),
    ("horizon", np.bool_(True), "horizon"),
    ("projected", True, "projected session count"),
    ("projected", np.bool_(True), "projected session count"),
    ("mre", True, "smallest relevant effect"),
    ("mre", np.bool_(True), "smallest relevant effect"),
))
def test_hac_rejects_invalid_horizon_and_boolean_parameters(parameter, value, error):
    losses = _readonly([[1.0]])
    settings = {"horizon": 2, "projected": 250, "mre": .02}
    settings[parameter] = value
    with pytest.raises(ValueError, match=error):
        gate.hac_blind_power(losses, losses, **settings)


@pytest.mark.parametrize("family", (2, 4, 8))
def test_hac_inclusive_boundary_and_native_scale(reference, family):
    case = next(row for row in reference["hac"] if row["scale"] == "nats" and row["horizon"] == 5)
    base, candidate = map(_readonly, (case["base"], case["candidate"]))
    assert np.nanmean(base) < 0.0
    kwargs = {"horizon": 5, "projected": case["projected"], "scale": "nats"}
    full = gate.hac_blind_power(base, candidate, mre=1.0, **kwargs)
    bound = full[f"mde_nats_bonf{family}"]
    assert bound > 0.0
    at_bound = gate.hac_blind_power(base, candidate, mre=bound, **kwargs)
    assert at_bound["verdict"] == f"POWERED_B{family}"
    assert at_bound["mean_L_base"] is None and "mde_rel_bonf8" not in at_bound


def test_cones_reference_strict_seven_quantile_mean(reference):
    inp = reference["cones"]
    returns = _readonly([[row["y"]] for row in inp])
    cone = SimpleNamespace(
        quantiles=_readonly([[row["qs"]] for row in inp]),
        var_left=_readonly([[row["var"]] for row in inp]),
        es_left=_readonly([[row["es"]] for row in inp]),
    )
    scores = gate.cone_losses(returns, cone)
    for i, metric in enumerate(gate.CONE_METRICS):
        _reference(scores[metric].ravel(), [row["expected"][i] for row in inp])


def test_end_to_end_shared_barrier_events_and_dynamic_fhs_thresholds(reference):
    setup = reference["touch"]
    high, low, sig_base, sig_cand, ends = map(_readonly, (
        setup["high"], setup["low"], setup["sigma_base"], setup["sigma_cand"], setup["ends"],
    ))
    steps = _readonly(setup["steps"])[:, None, None]
    barrier = _readonly(sig_base[..., None] * p5a.BARRIER_KS)
    expected = setup["expected"]
    _reference(barrier, expected["barrier"])
    events = _readonly(gate.touch_events(high, low, barrier))
    _reference(events, expected["events"])
    wrong_barrier = _readonly(sig_cand[..., None] * p5a.BARRIER_KS)
    wrong = gate.touch_events(high, low, wrong_barrier)
    _reference(wrong, expected["wrong_events"])
    common = np.isfinite(events) & np.isfinite(wrong)
    assert (events[common] != wrong[common]).any()

    for label, kind, sig in (("candidate", gate.DRIFT, sig_cand), ("baseline", gate.REFLECT, sig_base)):
        probabilities = _readonly(gate._touch_forecast(kind, high, low, sig, sig_base, ends, steps, {"US_FULL": [0, 1]}))
        _reference(probabilities, expected[f"{label}_probability"])
        scored = gate.touch_losses(events, probabilities)
        _reference(scored["mean_brier_8b"], expected[f"{label}_brier"])
        _reference(scored["mean_logloss_8b"], expected[f"{label}_logloss"])

    fhs = gate.fhs_touch_at_barriers(high, low, sig_cand, ends, barrier, min_history=setup["min_history"])
    _reference(fhs, expected["fhs_probability"])
    same_backbone = gate.fhs_touch_at_barriers(high, low, sig_cand, ends, wrong_barrier,
                                               min_history=setup["min_history"])
    finite = np.isfinite(fhs) & np.isfinite(same_backbone)
    assert (fhs[finite] != same_backbone[finite]).any()


def test_evaluation_slice_uses_only_evaluation_origins_and_local_label_indices():
    h = 2
    path = SimpleNamespace(**{name: _readonly(np.arange(7)[:, None]) for name in gate._EXCURSIONS})
    path.label_end_idx = _readonly(np.array([h, 3, 4, 5, 6, -1, -1])[:, None])
    segment = gate._evaluation_slice(path, 3)
    np.testing.assert_array_equal(segment["log_return"].ravel(), [3, 4, 5, 6])
    np.testing.assert_array_equal(segment["label_end"].ravel(), [2, 3, -1, -1])


@pytest.mark.parametrize("source", ("intraday", "extrema", "orats_source", "orats_effective"))
def test_out_of_pilot_returned_vintage_rejected_before_scoring(source, monkeypatch, tmp_path):
    last = gate.PILOT_END
    late = last + timedelta(days=1)
    calls = []
    def observations(catalog, symbols):
        calls.append("intraday")
        return {symbols[0]: (SimpleNamespace(trade_date=late if source == "intraday" else last),)}
    def extrema(catalog, symbols, *, through):
        assert through == last
        calls.append("extrema")
        return {symbols[0]: (SimpleNamespace(trade_date=late if source == "extrema" else last),)}
    def orats(catalog, *, through, symbols):
        assert through == last
        calls.append("orats")
        key = (symbols[0], late if source == "orats_effective" else last)
        return SimpleNamespace(cores={key: SimpleNamespace(source_trade_date=late if source == "orats_source" else last)},
                               summaries={}, wham={})
    monkeypatch.setattr(gate.p2, "load_intraday_pilot", observations)
    monkeypatch.setattr(gate.p5a, "load_session_extrema", extrema)
    monkeypatch.setattr(gate.p2, "load_orats_snapshots", orats)
    monkeypatch.setattr(gate, "_pilot_cells", lambda *args: pytest.fail("A late vintage reached scoring"))
    report, ledger = tmp_path / "report.json", tmp_path / "ledger.jsonl"
    with pytest.raises(HoldoutBarrierBreachError, match="pilot cutoff"):
        gate.run_pilot("unused", "unused", report_path=report, ledger_path=ledger)
    assert calls == (["intraday"] if source == "intraday" else ["intraday", "extrema"] if source == "extrema"
                     else ["intraday", "extrema", "orats"])
    assert not report.exists() and not ledger.exists()


def test_exclusive_writer_preserves_racing_owner_and_rolls_back(tmp_path):
    report, ledger = tmp_path / "report.json", tmp_path / "ledger.jsonl"
    ledger.write_bytes(b"previous owner\n")
    with pytest.raises(FileExistsError):
        gate._write_artifacts(report, ledger, b"new report\n", b"new ledger\n")
    assert not report.exists()
    assert ledger.read_bytes() == b"previous owner\n"


def _assert_no_forbidden(value):
    if isinstance(value, dict):
        assert not FORBIDDEN.intersection(value)
        for nested in value.values():
            _assert_no_forbidden(nested)
    elif isinstance(value, list):
        for nested in value:
            _assert_no_forbidden(nested)


def _assert_blind(cell):
    assert all(cell[key] is None for key in REDACTED)
    units = "nats" if cell["metric"].startswith("fz0_") else "rel"
    for family in gate.FAMILIES:
        expected = f"mde_{units}_bonf{family}"
        assert expected in cell
        if units == "rel":
            assert cell[f"mde_abs_bonf{family}"] is None
            assert f"mde_nats_bonf{family}" not in cell
        else:
            assert f"mde_abs_bonf{family}" not in cell and f"mde_rel_bonf{family}" not in cell


def _grid_identity(cell):
    return (cell["leg"], cell.get("monitor"), cell["candidate"], cell["baseline"],
            cell["metric"], cell["universe"], cell["horizon"])


def test_real_report_and_ledger_are_blind_sealed_complete_and_linked(monkeypatch):
    report = _json_strict(_lf_bytes(gate.REPORT_PATH))
    rows = [_json_strict(line) for line in _lf_bytes(gate.LEDGER_PATH).splitlines()]
    assert len(report["cells"]) == 584 and len(rows) == 585 and rows[0]["event"] == "P5B_RUN"
    assert rows[0]["n_cells"] == 584
    assert rows[0]["results_sha256"] == report["report_sha256"]
    assert report["eval_start"] == "2021-08-19" and report["pilot_end"] == "2022-01-13"
    _assert_no_forbidden(report)
    _assert_no_forbidden(rows)
    for item in (report, *rows):
        assert item["oos_access"] is item["holdout_access"] is False
        for key in ("max_loaded_trade_date", "max_orats_effective_date"):
            assert gate.PILOT_START <= date.fromisoformat(item[key]) <= gate.PILOT_END
        for key in ("report_sha256", "data_sha256", "code_sha"):
            assert item[key] == report[key]
    assert report["report_sha256"] == _digest({k: v for k, v in report.items() if k != "report_sha256"})
    assert report["code_sha"] == gate._code_sha()
    assert report["data_sha256"] == _digest(report["pilot_input_sha256"])

    expected = set()
    for leg, monitors, pairs, metrics in (
        ("cones", (None,), gate.CONE_PAIRS, gate.CONE_METRICS),
        ("touch", gate.MONITORS, gate.TOUCH_PAIRS, gate.TOUCH_METRICS),
    ):
        expected.update((leg, monitor, "+".join(candidate), "+".join(baseline), metric, universe, h)
                        for candidate, baseline in pairs for metric in metrics for monitor in monitors
                        for universe in gate.UNIVERSES for h in (2, 5))
    assert {_grid_identity(cell) for cell in report["cells"]} == expected
    for cell, row in zip(report["cells"], rows[1:], strict=True):
        _assert_blind(cell)
        _assert_blind(row)
        assert row["event"] == "P5B_CELL"
        assert row["results_sha256"] == row["cell_sha256"] == _digest(cell)
        assert {key: row[key] for key in cell} == cell
        if cell["leg"] == "touch":
            assert cell["barrier_sigma_source"] == cell["baseline"].split("+")[0]

    monkeypatch.setattr(gate, "_load_pilot_sources", lambda *args: pytest.fail("Attempted to reload finished pilot"))
    with pytest.raises(FileExistsError):
        gate.run_pilot("unused", "unused")


@pytest.fixture(scope="module")
def pilot_inputs():
    intraday_path = os.environ.get("V2_1_INTRADAY_CATALOG")
    daily_path = os.environ.get("V2_1_DAILY_CATALOG")
    if intraday_path is None or daily_path is None:
        pytest.fail("Both PIT catalog paths are required for the P5b pilot verification")
    approved = gate.intraday.load_universes()
    universes = {name: approved[name] for name in gate.UNIVERSES}
    symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    data, extrema, snapshots, latest = gate._load_pilot_sources(intraday_path, daily_path, symbols)
    return data, extrema, snapshots, universes, latest


def _causal_forecasts(data, extrema, snapshots, universes, dates):
    start = dates.index(gate.EVAL_START)
    pools = gate._pools(universes, tuple(data))
    paths = p5a.build_excursion_targets(dates, data, extrema)
    by_horizon = {}
    for h, path in paths.items():
        evaluation = gate._evaluation_slice(path, start)
        sigmas = {model: _readonly(values) for model, values in
                  gate._pilot_sigmas(data, snapshots, universes, dates, h).items()}
        outputs = {("sigma", model): values for model, values in sigmas.items()}
        returns, ends = (_readonly(evaluation[name]) for name in ("log_return", "label_end"))
        assert np.isnan(returns[-h:]).all()
        spy = path.symbols.index("SPY")
        for model, values in sigmas.items():
            assert np.isfinite(values[-h:, spy]).all(), (dates[-1], h, model)

        for model in (gate.CC_FULL, gate.HEXP_FULL, gate.CC):
            cones = gate._fhs_cones(returns, sigmas[model], ends, pools)
            outputs.update({("FHS_POOL", model, field): values
                            for field, values in zip(cones._fields, cones, strict=True)})

        atr = sigmas[gate.ATR]
        for monitor in gate.MONITORS:
            high = _readonly(evaluation[f"{monitor}_max"])
            low = _readonly(evaluation[f"{monitor}_min"])
            steps = h if monitor == "daily_close" else evaluation["expected_5m_steps"][:, None, None]
            for model in (gate.CC_FULL, gate.HEXP_FULL):
                sig = sigmas[model]
                for kind in (gate.DRIFT, gate.EXTREMA):
                    outputs[kind, model, monitor] = gate._touch_forecast(
                        kind, high, low, sig, sig, ends, steps, pools,
                    )
            sig = sigmas[gate.CC_FULL]
            for kind in (gate.DRIFT, gate.EXTREMA):
                outputs[kind, gate.CC_FULL, monitor, gate.ATR] = gate._touch_forecast(
                    kind, high, low, sig, atr, ends, steps, pools,
                )
        assert all(np.isfinite(values[-h:, spy]).all() for name, values in outputs.items()
                   if len(name) >= 3 and name[1] == gate.CC_FULL), (dates[-1], h)
        by_horizon[h] = outputs
    return by_horizon


def test_pilot_input_hashes_and_causal_prefixes(pilot_inputs):
    data, extrema, snapshots, universes, latest = pilot_inputs
    report = _json_strict(_lf_bytes(gate.REPORT_PATH))
    assert latest == {name: report[name] for name in latest}
    assert report["pilot_input_sha256"] == gate._source_hashes(data, extrema, snapshots)
    dates = gate._nyse_dates(gate.PILOT_START, gate.PILOT_END)
    full = _causal_forecasts(data, extrema, snapshots, universes, dates)
    cuts = (date(2021, 10, 5), date(2021, 10, 21), date(2021, 11, 4),
            date(2021, 11, 19), date(2021, 12, 15))
    for cut in cuts:
        prefix = dates[:dates.index(cut) + 1]
        observations = {ticker: tuple(row for row in rows if row.trade_date <= cut)
                        for ticker, rows in data.items()}
        extremes = {ticker: tuple(row for row in rows if row.trade_date <= cut)
                    for ticker, rows in extrema.items()}
        vintages = replace(snapshots, **{
            name: {key: row for key, row in getattr(snapshots, name).items()
                   if key[1] <= cut and row.source_trade_date <= cut}
            for name in ("cores", "summaries", "wham")
        })
        short = _causal_forecasts(observations, extremes, vintages, universes, prefix)
        count = len(prefix) - dates.index(gate.EVAL_START)
        for horizon, outputs in short.items():
            for name, actual in outputs.items():
                expected = full[horizon][name][:count]
                dtype = np.uint64 if actual.dtype == np.float64 else actual.dtype
                np.testing.assert_array_equal(actual.view(dtype), expected.view(dtype),
                                              err_msg=f"{cut=}, {horizon=}, {name=}")
