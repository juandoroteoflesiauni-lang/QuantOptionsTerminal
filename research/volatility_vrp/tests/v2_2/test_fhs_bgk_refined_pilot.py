"""Reference, strict pilot truncation and artifact checks for P5d-a."""

from collections import Counter
from dataclasses import replace
from datetime import date
import hashlib
import json
import math
import os

import numpy as np
import pytest

from validation_harness import compute_report_sha256
from volatility_vrp.v2_2 import fhs_bgk_refined_pilot as gate


def _load(path):
    raw = path.read_bytes()
    assert b"\r" not in raw and raw.endswith(b"\n")
    def reject(value):
        raise ValueError(value)
    return json.loads(raw, parse_constant=reject)


@pytest.fixture(scope="module")
def reference():
    return _load(gate.p5b.ROOT / "fixtures/v2_2_fhs_bgk_refined_pilot_reference.json")


def _readonly(x):
    result = np.asarray(x, dtype=float)
    result.setflags(write=False)
    return result


def _parity(actual, expected):
    actual, expected = np.asarray(actual), np.asarray(expected, dtype=float)
    assert actual.shape == expected.shape
    np.testing.assert_array_equal(np.isnan(actual), np.isnan(expected))
    ordinary = np.isfinite(expected) & (np.abs(expected) < 1e100)
    extreme = np.isfinite(expected) & ~ordinary
    np.testing.assert_allclose(actual[ordinary], expected[ordinary], rtol=0, atol=1e-12)
    np.testing.assert_allclose(actual[extreme], expected[extreme], rtol=1e-12, atol=0)


def test_sanitize_and_earnings_reference(reference):
    case = reference["sanitizer"]
    raw = _readonly([*case["raw"], np.inf, -np.inf])
    _parity(gate.sanitize_summary_field(raw), [*case["summary"], None, None])
    _parity(gate.sanitize_positive_iv(raw), [*case["positive_iv"], None, None])
    assert gate.sanitize_summary_field(0.) == 0.
    case = reference["earnings"]
    result = gate.compute_asinh_ern_iv_spread(_readonly(case["iv"]), _readonly(case["ex"]))
    _parity(result, case["expected"])
    _parity(result[:3], [2.66, 4.24, None])


def test_step_cdf_and_es_reflection(reference):
    for case in reference["steps"]:
        x, w = _readonly(case["values"]), _readonly(case["weights"])
        q, a = case["quantiles"], case["alphas"]
        got = gate.weighted_step_quantiles_and_es(x, w, q, a)
        for field, values in zip(got, case["expected"], strict=True):
            _parity(field, values)
        assert np.all(got.es <= got.var) and np.all(got.quantiles[1:] >= got.quantiles[:-1])
        with np.errstate(over="raise", invalid="raise"):
            reflected = gate.weighted_step_quantiles_and_es(-x, w, q, a)
        assert np.isfinite(reflected.es).all() and np.all(reflected.es <= reflected.var)
        flip = gate.weighted_step_quantiles_and_es(x[::-1], w[::-1], q, a)
        for first, second in zip(got, flip, strict=True):
            np.testing.assert_array_equal(first, second)


@pytest.mark.parametrize(("n", "q"), ((20, .50), (200, .05), (40, .25), (100, .10)))
def test_exact_equal_mass_quantile_crossings(n, q):
    result = gate.weighted_step_quantiles_and_es(_readonly(np.arange(float(n))), _readonly(np.ones(n)),
                                                (q,), (q,))
    assert result.quantiles[0] == result.var[0] == 9.0


def test_large_equal_mass_es_matches_closed_form():
    n = 10_000
    values = _readonly(1e6+np.arange(float(n)))
    weights = _readonly(np.ones(n))
    alphas = (.5, 1.-1e-16)
    result = gate.weighted_step_quantiles_and_es(values, weights, (.5,), alphas)
    for alpha, es in zip(alphas, result.es, strict=True):
        mass = alpha*n
        whole = math.floor(mass)
        fraction = mass-whole
        expected = 1e6+(whole*(whole-1)/2+whole*fraction)/mass
        assert es == pytest.approx(expected, rel=1e-12, abs=0.0)


@pytest.mark.parametrize(("case_id", "expected"), ((0, -5e-200), (1, -5e-161), (2, 1e-200)))
def test_subnormal_es_and_zero_effective_mass(reference, case_id, expected):
    case = reference["small_tails"][case_id]
    result = gate.weighted_step_quantiles_and_es(_readonly(case["values"]), _readonly(case["weights"]),
                                                (.5,), (case["alpha"],))
    assert case["expected_es"] == pytest.approx(expected, rel=1e-9, abs=0.0)
    assert result.es[0] == pytest.approx(case["expected_es"], rel=1e-9, abs=0.0)


@pytest.mark.parametrize("case_id", range(3))
def test_forecast_reference_and_unweighted_touch_limit(reference, case_id):
    panel = reference["panels"]
    r, high, low, sigma, ends, barriers = map(_readonly, panel["args"])
    case = panel["cases"][case_id]
    h = math.inf if case["halflife"] == "inf" else case["halflife"]
    count, n_eff = case["min_history"], case["min_neff"]
    cones = gate.compute_ewma_fhs_cones(r, sigma, ends, halflife=h, min_history=count, min_neff=n_eff)
    for name, field in zip(cones._fields, cones, strict=True):
        _parity(field, case["expected"][name])
    for var, es in ((cones.var_left, cones.es_left), (cones.var_right_reflected, cones.es_right_reflected)):
        good = np.isfinite(var)
        assert np.all(es[good] <= var[good])
    gap = np.diff(cones.quantiles, axis=-1)
    assert np.all(gap[np.isfinite(gap)] >= 0)
    pred = gate.compute_ewma_fhs_touch_at_barriers(high, low, sigma, ends, barriers,
                                                 halflife=h, min_history=count, min_neff=n_eff)
    _parity(pred, case["expected"]["touch"])
    p = pred[np.isfinite(pred)]
    assert len(p) and (p > 0).all() and (p < 1).all()
    moves = np.diff(pred.reshape(*sigma.shape, 2, barriers.shape[-1]), axis=-1)
    assert (moves[np.isfinite(moves)] <= 0).all()
    if math.isinf(h):
        legacy = gate.p5b.fhs_touch_at_barriers(high, low, sigma, ends, barriers, min_history=count)
        np.testing.assert_array_equal(pred.view(np.uint64), legacy.view(np.uint64))


def test_kish_gate_can_reclose_when_raw_history_grows():
    r = _readonly([[-2., 0., 1.], [3., None, None], [None]*3, [None]*3])
    sigma = _readonly(np.ones_like(r))
    ends = _readonly([[0,0,0], [1,-1,-1], [-1]*3, [-1]*3])
    barriers = _readonly(np.broadcast_to([.5,1.,1.5,2.], (*sigma.shape,4)))
    kwargs = {"halflife": .25, "min_history": 3, "min_neff": 2.9}
    cones = gate.compute_ewma_fhs_cones(r, sigma, ends, **kwargs)
    touch = gate.compute_ewma_fhs_touch_at_barriers(r, r, sigma, ends, barriers, **kwargs)
    assert cones.history_count[1, 0] == 3 and cones.history_count[2, 0] == 4
    assert cones.effective_history[1, 0] == 3.0 and cones.effective_history[2, 0] < 2.9
    for panel in (cones.quantiles, touch):
        assert np.isfinite(panel[1]).all()
        assert np.isnan(panel[2]).all()


@pytest.mark.parametrize(("name", "value"), [
    ("halflife", True), ("halflife", np.bool_(True)), ("halflife", 0.), ("halflife", math.nan),
    ("halflife", -math.inf), ("min_history", True), ("min_history", np.bool_(True)),
    ("min_history", 0), ("min_history", 2.), ("min_neff", False), ("min_neff", np.bool_(False)),
    ("min_neff", .9), ("min_neff", math.inf), ("min_neff", math.nan),
])
def test_invalid_weighting_policies(name, value):
    u = _readonly([[1.]])
    barriers = _readonly([[[1.,2.,3.,4.]]])
    with pytest.raises(ValueError, match=name):
        gate.compute_ewma_fhs_cones(u, u, u, **{name: value})
    with pytest.raises(ValueError, match=name):
        gate.compute_ewma_fhs_touch_at_barriers(u, u, u, u, barriers, **{name: value})


def test_invalid_step_input():
    with pytest.raises(ValueError):
        gate.weighted_step_quantiles_and_es([1.], [0.], [.5], [.05])
    with pytest.raises(ValueError):
        gate.weighted_step_quantiles_and_es([1.], [1.], [.8,.4], [.05])
    with pytest.raises(ValueError):
        gate.weighted_step_quantiles_and_es([1.], [1.], [.5], [1.])


@pytest.fixture(scope="module")
def pilot():
    selected = ("SPY", "QQQ", "NVDA", "CERN", "SPLK", "TSM", "BABA", "GGAL")
    universes = {"US_FULL": selected[:5], "SPY": ("SPY",), "QQQ": ("QQQ",), "ADR_DUAL": selected[5:]}
    paths = (os.environ["V2_1_INTRADAY_CATALOG"], os.environ["V2_1_DAILY_CATALOG"])
    data, extrema, snapshots, latest = gate._load_pilot_sources(*paths, selected)
    assert all(day <= "2022-01-13" for day in latest.values())
    assert all(source.source_trade_date < day <= gate.PILOT_END
               for table in (snapshots.cores, snapshots.summaries, snapshots.wham)
               for (_, day), source in table.items())
    return data, extrema, snapshots, universes


def _subsets(data, extrema, snapshots, cut):
    sources = [{symbol: tuple(row for row in rows if row.trade_date <= cut) for symbol, rows in group.items()}
               for group in (data, extrema)]
    sources.append(replace(snapshots, **{
        name: {key: row for key, row in getattr(snapshots, name).items() if key[1] <= cut}
        for name in ("cores", "summaries", "wham")
    }))
    return sources


def _forecasts(data, extrema, snapshots, universes, cut):
    dates = gate._nyse_dates(gate.PILOT_START, cut)
    paths = gate.p5a.build_excursion_targets(dates, data, extrema)
    pools = gate.p5b._pools(universes, tuple(data))
    outputs = {}
    for h in gate.intraday.HORIZONS:
        outcomes, _, _, sigma = gate._pilot_products(dates, data, snapshots, universes, paths, h)
        assert np.isnan(outcomes["log_return"][-h:]).all()
        assert all(np.isfinite(s[-h:, 0]).all() for s in sigma.values())
        y, ends = outcomes["log_return"], outcomes["label_end"]
        for model, sig in sigma.items():
            outputs[h, model, "sigma"] = sig
            cones = gate._pooled_cones(gate.EWMA_FHS, y, sig, ends, pools)
            outputs.update({(h, model, field): array
                            for field, array in zip(cones._fields, cones, strict=True)})
            for monitor in gate.MONITORS:
                hi, lo = (outcomes[f"{monitor}_{side}"] for side in ("max", "min"))
                outputs[h, model, monitor] = gate._touch_probabilities(
                    gate.EWMA_EXTREMA, hi, lo, sig, sigma[gate.ATR], ends, None, pools,
                )
    return outputs


def test_real_pilot_recomputed_prefixes_bit_exact(pilot):
    data, extrema, snapshots, universes = pilot
    full = _forecasts(data, extrema, snapshots, universes, gate.PILOT_END)
    assert np.isfinite(full[5, gate.CC_CLEAN, "quantiles"][-1, 0]).all()
    assert np.isfinite(full[5, gate.CC_CLEAN, "hl_5m"][-1, 0]).all()
    for cut in (date(2021,10,7), date(2021,10,21), date(2021,11,4), date(2021,11,19), date(2021,12,15)):
        short = _forecasts(*_subsets(data, extrema, snapshots, cut), universes, cut)
        assert set(short) == set(full)
        for label, values in short.items():
            dtype = np.uint64 if values.dtype == np.float64 else values.dtype
            np.testing.assert_array_equal(values.view(dtype), full[label][:len(values)].view(dtype),
                                          err_msg=f"{cut}: {label}")


def test_pilot_grid_provenance_redaction_and_exclusive_writer(monkeypatch):
    report = _load(gate.REPORT_PATH)
    raw = gate.LEDGER_PATH.read_bytes()
    assert b"\r" not in raw and raw.endswith(b"\n")
    rows = [json.loads(line) for line in raw.splitlines()]
    assert len(rows) == 657 and len(report["cells"]) == 656
    assert report["pilot_split"] == "2021-08-18" and report["eval_start"] == "2021-08-19"
    assert Counter(cell["leg"] for cell in report["cells"]) == {"qlike": 40, "cones": 360, "touch": 256}
    assert len({(c["leg"], c["candidate"], c["baseline"], c["metric"], c.get("monitor"), c["horizon"], c["universe"])
                for c in report["cells"]}) == 656
    digest = report.pop("report_sha256")
    assert digest == compute_report_sha256(report)
    assert report["code_sha"] == gate._code_sha()
    assert report["data_sha256"] == compute_report_sha256(report["pilot_input_sha256"])
    assert all(len(bytes.fromhex(hash_)) == hashlib.sha256().digest_size for hash_ in report["pilot_input_sha256"].values())
    for item in [report, *rows]:
        assert item["oos_access"] is item["holdout_access"] is False
        assert all(item[k] == report[k] and item[k] <= "2022-01-13"
                   for k in ("max_loaded_trade_date", "max_orats_effective_date"))
    assert rows[0]["event"] == "P5D_PILOT_RUN" and rows[0]["results_sha256"] == digest
    forbidden = {"mean_L_cand", "mean_d", "t_stat", "p_value", "hit_rate", "touch_rate", "coverage"}

    def check_keys(x):
        if isinstance(x, dict):
            assert not forbidden.intersection(x)
            for value in x.values():
                check_keys(value)
        elif isinstance(x, list):
            for child in x:
                check_keys(child)

    check_keys(report)
    check_keys(rows)
    for c, row in zip(report["cells"], rows[1:], strict=True):
        assert row["event"] == "P5D_PILOT_CELL" and row["results_sha256"] == compute_report_sha256(c)
        assert row["report_sha256"] == digest and row["code_sha"] == report["code_sha"]
        assert {key: row[key] for key in c} == c
        assert all(c[key] is None for key in ("mean_L_base", "gamma_0", "omega",
                                             *(f"mde_abs_bonf{k}" for k in gate.FAMILIES)))
        if c["metric"].startswith("fz0"):
            assert all(f"mde_nats_bonf{k}" in c and f"mde_rel_bonf{k}" not in c for k in gate.FAMILIES)
        if c["leg"] == "touch":
            assert c["barrier_sigma_source"] == c["baseline"].split("+")[0]
    monkeypatch.setattr(gate, "_load_pilot_sources", lambda *args: pytest.fail("Pilot loader called on rerun"))
    with pytest.raises(FileExistsError):
        gate.run_pilot("unused", "unused")
