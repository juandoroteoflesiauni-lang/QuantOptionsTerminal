"""Numerical, calendar and custody checks for the sealed P4b OOS runner."""

from __future__ import annotations

from datetime import date
import hashlib
import json
import math
import os
from pathlib import Path

import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256
from validation_harness.metrics import qlike_loss
from volatility_vrp.v2_1 import intraday_features as p2
from volatility_vrp.v2_1 import oos_validation as oos
from volatility_vrp.v2_1.purged_pbo import cscv_partitions, purged_pbo
from volatility_vrp.v2_1.qlike_exp_ridge import QlikeExpRidgeFit


ROOT = Path(__file__).resolve().parents[4]
REF = json.loads((ROOT / "fixtures/v2_1_oos_validation_reference.json").read_text(encoding="utf-8"))


def readonly(x, dtype=float):
    a = np.asarray(x, dtype=dtype)
    a.setflags(write=False)
    return a


def parity(observed, expected):
    got, ref = np.asarray(observed, dtype=float), np.asarray(expected, dtype=float)
    assert got.shape == ref.shape
    np.testing.assert_array_equal(np.isnan(got), np.isnan(ref))
    finite = np.isfinite(ref)
    error = np.abs(got[finite] - ref[finite])
    assert np.all(error <= 1e-9)
    nonzero = ref[finite] != 0.0
    assert np.all(error[nonzero] <= 1e-9 * np.abs(ref[finite][nonzero]))


@pytest.mark.parametrize("case", REF["cscv"], ids=lambda case: f"blocks={case['blocks']}")
def test_cscv_complete_partition_reference(case):
    scores = readonly(case["scores"])
    args = (case["blocks"], case["purge"], case["embargo"])
    out = purged_pbo(scores, n_blocks=args[0], purge=args[1], embargo=args[2])
    parity(out["pbo"], case["pbo"])
    parity(out["pbo_strict"], case["pbo_strict"])
    raw = list(cscv_partitions(len(scores), *args))
    assert len(raw) == math.comb(args[0], args[0] // 2)
    for (blocks, is_rows, oos_rows), actual, ref in zip(raw, out["partitions"], case["partitions"], strict=True):
        assert blocks == tuple(ref["oos_blocks"])
        assert is_rows.tolist() == ref["raw_is"] and oos_rows.tolist() == ref["raw_oos"]
        assert actual["n_is"] == len(ref["paired_is"]) and actual["n_oos"] == len(ref["paired_oos"])
        if "winner" in ref:
            assert actual["winner"] == ref["winner"]
            for key in ("rank", "logit", "degradation"):
                parity(actual[key], ref[key])


def test_pbo_boundary_counts_and_exact_zero_logit():
    scores = readonly(np.ones((300, 24)))
    out = purged_pbo(scores, purge=4)
    assert out["n_partitions"] == out["n_usable"] == 252
    assert out["pbo"] == 1 and out["pbo_strict"] == 0


@pytest.mark.parametrize("case", REF["vol_targeting"], ids=lambda case: f"{case['cost']}bps")
def test_causal_weight_turnover_and_net_cost(case):
    forecast, next_log_returns = readonly(case["forecast"]), readonly(case["log_returns"])
    got = oos.vol_targeting(forecast, next_log_returns, case["cost"])
    for key in ("weight", "turnover", "net"):
        parity(got[key], case[key])
    next_perturbed = np.where(np.isfinite(next_log_returns), next_log_returns + 0.05, np.nan)
    np.testing.assert_array_equal(oos.vol_targeting(forecast, readonly(next_perturbed), case["cost"])["weight"],
                                  got["weight"])
    np.testing.assert_array_equal(got["abstained"], ~np.isfinite(forecast))


def test_dsr_matches_independent_periodic_reference():
    case = REF["dsr"]
    got = oos.periodic_dsr(readonly(case["daily"]), case["n_trials"], readonly(case["trial_sharpes"]))
    assert got["n_trials_m"] == case["n_trials"]
    for key in ("dsr", "sharpe_observed", "sharpe_benchmark_sr_star", "kurtosis_pearson", "skewness"):
        parity(got[key], case[key])


def test_holm_fixed_k_and_dm_hac_calendar_gap_reference():
    case = REF["holm"][0]
    parity(oos.holm_adjust(readonly(case["values"])), case["expected"])
    invalid = oos.holm_adjust(readonly([0.001, 0.03, 0.045, 0.3, 0.4, np.nan]))
    assert invalid[0] == 0.006 and math.isnan(invalid[-1])
    case = REF["dm"]
    got = oos.paired_dm(readonly(case["base"]), readonly(case["candidate"]), 2)
    parity(got["rel_gain"], case["rel_gain"])
    for mode, ref in case["expected"].items():
        assert got[mode]["lag"] == ref["lag"]
        for key in ("se", "p", "rel_ci95"):
            parity(got[mode][key], ref[key])
    y, f = readonly([0.2, 0.3, 0.4]), readonly([0.16, 0.2, 0.25])
    parity(oos._pointwise_loss(y, f).mean(), qlike_loss(y, f))


def test_degenerate_hac_and_spa_do_not_produce_a_pvalue():
    constant = readonly(np.full(999, 1e20))
    with_gap = readonly(np.r_[constant, np.nan])
    assert math.isnan(oos._hac_se(constant, 4)[0])
    assert math.isnan(oos._hac_se(with_gap, 4)[0])
    response = oos._spa(readonly(np.column_stack((constant, constant))), {})
    assert math.isnan(response["p_consistent"])
    assert response["reason"] == "DEGENERATE_LOSS_DIFFERENTIALS"


def test_ledger_failed_attempt_can_retry_without_rewriting(tmp_path, monkeypatch):
    prefix = b"{}\n" * 3784
    monkeypatch.setattr(oos, "LEDGER_PREFIX_SHA", hashlib.sha256(prefix).hexdigest())
    path = tmp_path / "ledger.jsonl"
    path.write_bytes(prefix)
    ledger = oos.OosLedger(path, manifest_sha256="s", code_sha="c", data_sha256="d")
    ledger.seed = 20260527
    ledger.provenance.update(phase=oos.PHASE, oos_access=True)
    with pytest.raises(OSError):
        with ledger.trial(family_id="P4B_RUN", config_id="test"):
            raise OSError("failed publication")
    oos._check_ledger_prefix(path)
    with ledger.trial(family_id="P4B_RUN", config_id="test"):
        with pytest.raises(ValueError, match="active or completed"):
            oos._check_ledger_prefix(path)
    with pytest.raises(ValueError, match="active or completed"):
        oos._check_ledger_prefix(path)
    assert path.read_bytes().startswith(prefix)


def test_canonical_refit_purge_and_inner_fold_calendar():
    origins = np.arange(100)
    labels = readonly(np.stack((origins + 2, origins + 5), axis=1), int)
    y = readonly(np.ones(labels.shape))
    train = oos.purged_train(y, labels, 80)
    np.testing.assert_array_equal(np.flatnonzero(train[:, 0]), np.arange(78))
    np.testing.assert_array_equal(np.flatnonzero(train[:, 1]), np.arange(75))
    assert oos.inner_folds(100, 5) == ((39, 57), (57, 75), (75, 95))
    for start, stop in oos.inner_folds(100, 5):
        fit_rows = oos.purged_train(y, labels, start)
        assert stop > start and int(labels[fit_rows].max()) < start
    assert oos.inner_folds(23, 5) == ()


def _synthetic_panel(stop):
    dates = oos._nyse_dates(oos.PILOT_START, stop)
    t = np.arange(len(dates))[:, None]
    symbol = np.arange(3)[None, :]
    rv = 0.00001 * (10 + (3 * t + symbol) % 19 + (t % 11) / 3)
    log_rv = np.log(rv)
    base = np.stack((log_rv, log_rv * 0.85 + (t % 17 + symbol) / 13,
                     log_rv * 0.62 + (t % 13 + symbol) / 19,
                     np.cos(t / 8 + symbol), np.sin(t / 13 + symbol),
                     np.cos(t / 17 + symbol) / 2, (t % 7 + symbol) / 20,
                     np.sin(t / 7 + symbol), np.cos(t / 19 + symbol)), axis=-1)
    hx = base.copy()
    hx[:, :, 1] += np.sin(t / 6 + symbol) / 8
    features = {m: readonly(x[:, :, :n]) for m, x, n in zip(oos.CANDIDATES, (base,) * 3 + (hx,) * 3, (3, 5, 9) * 2)}
    y, label_end = {}, {}
    for h in (2, 5):
        target = np.full_like(rv, np.nan)
        for i in range(len(t) - h):
            target[i] = rv[i + 1:i + h + 1].mean(axis=0)
        y[h] = readonly(target)
        label_end[h] = readonly(np.where(np.isfinite(target), np.broadcast_to(t + h, target.shape), -1), int)
    return oos.Panel(dates, ("SPY", "QQQ", "AAPL"), features, readonly(rv), readonly(np.sqrt(rv) / 6),
                     readonly(rv / 2), readonly(1.1 * rv), y, label_end)


def test_prediction_overflow_in_one_row_and_exact_synthetic_walk_forward():
    fit = QlikeExpRidgeFit(readonly([0.0, 1.0, 0.0, 0.0]), readonly(np.zeros(3)), readonly(np.ones(3)), 0)
    features = readonly([[0.1, 0, 0], [0.2, 1, 1], [1000, 1, 1]])
    full = oos.predict_rows(fit, features)
    np.testing.assert_array_equal(oos.predict_rows(fit, features[:2]), full[:2])
    assert math.isnan(full[-1])
    universe = {"US_FULL": ("SPY", "QQQ", "AAPL"), "ADR_DUAL": ()}
    end = date(2022, 5, 20)
    for h in (2, 5):
        full, audits = oos.walk_forward(_synthetic_panel(end), universe, h, primary=True)
        assert audits[0]["refit_date"] == oos.OOS_START.isoformat()
        assert all(a["max_resolved_date"] < a["refit_date"] for a in audits)
        assert all(any(v in oos.RIDGES for v in a["cv_ridge"].values()) for a in audits)
        for cut in (date(2022, 2, 22), date(2022, 4, 1), date(2022, 5, 11)):
            truncated, _ = oos.walk_forward(_synthetic_panel(cut), universe, h, primary=True)
            for name, values in truncated.items():
                np.testing.assert_array_equal(values, full[name][:len(values)])
            assert np.isfinite(truncated[oos.PRIMARY][-1]).all()


def test_real_spy_and_us_subset_exact_prefixes():
    catalog = os.environ.get("QOT_V2_1_P4B_TEST_CATALOG")
    if not catalog:
        pytest.skip("Supply the P4b catalog for bounded real prefix checks")
    symbols = ("SPY", "QQQ", "NVDA", "SIVB")
    universes = {"US_FULL": symbols, "ADR_DUAL": ()}
    data = oos.load_observations(catalog, symbols)
    assert any(row.rollup is not None and row.rollup.split_ratio != 1 for row in data["NVDA"])
    assert max(row.trade_date for row in data["SIVB"]) < oos.CUTOFF
    complete = oos.build_panel(data, oos.CUTOFF, "primary")
    expected = {}
    for h in (2, 5):
        expected[h], audit = oos.walk_forward(complete, universes, h, primary=True)
        later = next(row for row in audit if row["refit_date"] > "2023-07-01")
        assert "SIVB" in later["pool_eligible"]["US_FULL:Pool_C_A"]
    for cut in (date(2022, 7, 1), date(2023, 3, 10), date(2024, 6, 11), date(2025, 3, 14), date(2026, 2, 5)):
        data_cut = oos.load_observations(catalog, symbols, through=cut)
        panel = oos.build_panel(data_cut, cut, "primary")
        assert panel.dates[-1] == cut
        for h in (2, 5):
            got, audit = oos.walk_forward(panel, universes, h, primary=True)
            for name, prediction in got.items():
                np.testing.assert_array_equal(prediction, expected[h][name][:len(prediction)])
            assert all(row["max_resolved_date"] < row["refit_date"] for row in audit)


def test_manifest_order_cutoffs_and_date_windows(tmp_path, monkeypatch):
    bad = tmp_path / "tampered.yaml"
    bad.write_bytes(oos.MANIFEST.read_bytes() + b"\n")
    called = []

    def load(catalog, *, through, symbols):
        called.append((through, symbols))
        return {"SPY": (p2.Observation(date(2026, 5, 28), None, None),)}

    monkeypatch.setattr(p2, "load_intraday_observations", load)
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        oos.load_observations("unused", ("SPY",), manifest_path=bad)
    with pytest.raises(HoldoutBarrierBreachError, match="beyond P4b cutoff"):
        oos.load_observations("unused", ("SPY",), through=date(2026, 5, 28))
    assert not called
    with pytest.raises(HoldoutBarrierBreachError, match="exceeds"):
        oos.load_observations("unused", ("SPY",))
    assert called == [(oos.CUTOFF, ("SPY",))]
    spec, digest = oos.read_manifest()
    assert spec["holdout_access"] is False
    assert spec["bootstrap_reps"] == 2000 and spec["bootstrap_seed"] == 20260527
    assert digest == hashlib.sha256(oos.MANIFEST.read_bytes()).hexdigest()
    dates = oos._nyse_dates(date(2022, 1, 14), oos.OOS_START)
    assert len(dates[:-1]) == spec["embargo_sessions"] == 22
    assert dates[-1] == oos.OOS_START > oos.PILOT_END


def test_promotion_is_exact_at_strict_and_inclusive_pbo_boundaries():
    spec, _ = oos.read_manifest()
    cells = [{"universe": u, "horizon": h, "pass_PartA": u == "US_FULL",
              "pass_PartB": u != "QQQ", "in_mcs": True}
             for u in ("US_FULL", "SPY", "QQQ") for h in (2, 5)]
    for pbo, verdict in ((0.2999, "PROMOTE_CANDIDATE"), (0.30, "MIXED"), (0.50, "MIXED"), (0.5001, "REJECT_ARCHIVE")):
        assert oos.promotion_decision(cells, {2: {"pbo": pbo}, 5: {"pbo": pbo}}, spec)[0] == verdict
    assert not any("pass_cell" in cell for cell in cells)


def test_oos_artifacts_sealed_strict_and_exact_ledger_prefix():
    def reject(value):
        raise ValueError(f"Unexpected JSON constant {value}")

    report = json.loads(oos.REPORT.read_bytes(), parse_constant=reject)
    json.dumps(report, allow_nan=False)
    digest = report.pop("report_sha256")
    assert compute_report_sha256(report) == digest
    assert report["holdout_access"] is False and report["oos_access"] is True
    assert report["max_loaded_trade_date"] <= oos.CUTOFF.isoformat()
    assert report["forecast_first_date"] == oos.OOS_START.isoformat()
    assert len(report["primary"]) == 6
    assert report["primary_rw_joint"]["bootstrap"]["horizon_floor"] == 5
    assert all(len(p["partitions"]) == 252 and p["n_configs"] == 24 for p in report["pbo"].values())
    assert report["manifest_sha256"] == hashlib.sha256(oos.MANIFEST.read_bytes()).hexdigest()
    lines = oos.LEDGER.read_bytes().splitlines(keepends=True)
    assert hashlib.sha256(b"".join(lines[:3784])).hexdigest() == oos.LEDGER_PREFIX_SHA
    events = [json.loads(line, parse_constant=reject) for line in lines[3784:]]
    assert events and all(e["holdout_access"] is False and e["oos_access"] is True
                          and e["manifest_sha256"] == report["manifest_sha256"]
                          and e["code_sha"] == report["code_sha"] and e["phase"] == oos.PHASE for e in events)
    root = [e for e in events if e["family_id"] == "P4B_RUN"]
    assert len(root) == 2 and root[-1]["results_sha256"] == digest
    children = [e for e in events if e["parent_trial_id"] == root[-1]["trial_id"]]
    assert len(children) + 2 == len(events) and len(children) == 2 * (33 * 10 + 20 * 10 + 6)
    assert {e["trial_id"] for e in children if e["event"] == "START"} == {
        e["trial_id"] for e in children if e["event"] == "END"
    }
