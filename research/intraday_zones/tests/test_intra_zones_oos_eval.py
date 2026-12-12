"""Independent P2 numerical fixtures, locked runner and causal prefix checks."""

from dataclasses import asdict, replace
from datetime import date, timedelta
from hashlib import sha256
import json
from math import isnan, nan
from pathlib import Path
from struct import pack
import subprocess
import sys
from types import SimpleNamespace

import numpy as np
import pytest

from intraday_zones import oos_eval as p2, pit, run_oos_validation as runner
from intraday_zones.events import BarrierOutcome, EventOutcome
from intraday_zones.levels import ORB, VP
from intraday_zones.placebos import MIRROR, TRANSFER
from validation_harness import inference


ROOT = Path(__file__).resolve().parents[3]
FIXTURE = ROOT / "fixtures/v2_3_intra_zones_oos_reference.json"
SCRIPT = ROOT / "tools/v2_3_intra_zones_oos_ref.py"
BASE = pit.PILOT_START


@pytest.fixture(scope="module")
def reference():
    return json.loads(FIXTURE.read_bytes())


def readonly(data):
    result = np.asarray(data, dtype=np.float64)
    result.setflags(write=False)
    return result


def row(symbol, offset, arm, value=nan, *, net2=nan, net4=nan, atr=None, wsd=None, family=ORB, horizon=6,
        gross=nan):
    return p2.EventRecord(symbol, BASE + timedelta(days=offset), offset, family, arm, horizon, 26, 0, False,
                          EventOutcome(value, net2, net4, BarrierOutcome(nan, atr), BarrierOutcome(nan, wsd)), raw_return_bps=gross)


def test_reference_reproducible(tmp_path):
    # Execute a copy so this test cannot regenerate or conceal a changed tracked fixture.
    tools = tmp_path / "tools"
    tools.mkdir()
    (tmp_path / "fixtures").mkdir()
    script = tools / SCRIPT.name
    script.write_bytes(SCRIPT.read_bytes())
    generated = tmp_path / "fixtures" / FIXTURE.name
    original = FIXTURE.read_bytes()
    assert b"\r" not in original
    for _ in range(2):
        result = subprocess.run([sys.executable, str(script)], check=True, capture_output=True, text=True)
        assert result.stdout.strip() == f"fixtures/{FIXTURE.name}"
        assert generated.read_bytes() == original


def test_strict_symbol_then_date_matching(reference):
    raw, out = reference["pairs"].values()
    records = tuple(row(symbol, day, arm, nan if val is None else val) for symbol, day, arm, val in raw)
    actual = p2.paired_daily(records)
    assert [((r.trade_date - BASE).days, r.n_symbols) for r in actual] == [(d, n) for d, _, n in out]
    assert [r.delta for r in actual] == pytest.approx([v for _, v, _ in out], abs=1e-9)
    assert p2.paired_daily(tuple(reversed(records))) == actual


def test_dm_bartlett_gaps_and_holm(reference):
    sample = readonly(reference["hac"]["input"])
    before = sample.tobytes()
    for lag, expected in reference["hac"]["output"].items():
        actual = p2.dm_hac(sample, int(lag))
        assert actual.n_dates == 7 and actual.max_lag == int(lag)
        fields = (actual.mean_delta_wsd, actual.se_hac, actual.t_stat, actual.p_dm_hac,
                  actual.ci95_lower, actual.ci95_upper)
        assert fields == pytest.approx(expected, abs=1e-9)
    assert p2.dm_hac(sample, 6).se_hac != p2.dm_hac(sample[np.isfinite(sample)], 6).se_hac
    assert sample.tobytes() == before and not sample.flags.writeable
    assert isnan(p2.dm_hac([1.0, nan, 1.0]).p_dm_hac)
    assert p2.dm_hac([nan, 0.13]).mean_delta_wsd == 0.13
    constant = p2.dm_hac([0.1, 0.1, 0.1])
    assert constant.mean_delta_wsd == pytest.approx(0.1, rel=0, abs=1e-15)
    assert all(isnan(v) for v in (constant.se_hac, constant.t_stat, constant.p_dm_hac,
                                  constant.ci95_lower, constant.ci95_upper))
    with pytest.raises(ValueError):
        p2.dm_hac([float("inf")])

    probs = readonly(reference["holm"]["input"])
    expected_holm = readonly(reference["holm"]["output"])
    np.testing.assert_allclose(p2.holm_adjust(probs), expected_holm, rtol=0, atol=1e-9, equal_nan=True)
    assert tuple(p2.holm_adjust([])) == ()
    assert not probs.flags.writeable
    for invalid in (-0.01, 1.01, float("inf"), -float("inf")):
        with pytest.raises(ValueError):
            p2.holm_adjust([invalid])


@pytest.mark.parametrize("key", ("pbo", "pbo_ties"))
def test_purged_pbo_reference(reference, key):
    data = reference[key]
    matrix = readonly(data["input"])
    rs = matrix.tobytes()
    s, purge, embargo, include_zero = data["params"]
    actual = p2.purged_pbo(matrix, S=s, purge=purge, embargo=embargo, include_zero_logits=include_zero)
    expected = data["output"]
    assert actual["pbo"] == pytest.approx(expected["pbo"], abs=1e-9)
    assert [[r["n_is"], r["n_oos"]] for r in actual["partitions"]] == expected["counts"]
    assert [r["winner"] for r in actual["partitions"] if "winner" in r] == expected["winners"]
    assert [r["logit"] for r in actual["partitions"] if "logit" in r] == pytest.approx(expected["logits"], abs=1e-9)
    assert matrix.tobytes() == rs and not matrix.flags.writeable
    if key == "pbo_ties":
        assert actual["pbo"] == 1
        assert p2.purged_pbo(matrix, S=s, purge=purge, embargo=embargo, include_zero_logits=False)["pbo"] == 0


def test_preregistered_pbo_partition_counts():
    scores = readonly(np.column_stack((np.arange(250), np.arange(250) + 1)))
    result = p2.purged_pbo(scores)
    assert result["n_partitions"] == result["n_usable"] == 252
    assert result["pbo"] == 0
    first = result["partitions"][0]
    assert first["oos_blocks"] == (0, 1, 2, 3, 4)
    assert first["n_oos"] == 125 and first["n_is"] == 103
    assert isnan(p2.purged_pbo(scores[:9])["pbo"])


def test_pbo_support_minima_preserve_partition_diagnostics():
    scores = np.column_stack((np.arange(252), np.arange(252) + 1)).astype(np.float64)
    adequate = p2.purged_pbo(scores, min_complete_dates=252, min_usable_partitions=126)
    assert adequate["n_complete_dates"] == 252 and adequate["n_usable"] == 252
    assert adequate["pbo"] == 0.0

    scores[1, 0] = nan
    sparse = p2.purged_pbo(scores, min_complete_dates=252, min_usable_partitions=126)
    assert sparse["n_complete_dates"] == 251 and sparse["n_usable"] == 252
    assert isnan(sparse["pbo"])
    at_minimum = p2.purged_pbo(scores[:20], min_complete_dates=1, min_usable_partitions=126)
    assert at_minimum["n_complete_dates"] == 19 and at_minimum["n_usable"] == 126
    assert at_minimum["pbo"] == 0.0
    scores[0, 0] = nan
    few_partitions = p2.purged_pbo(scores[:20], min_complete_dates=1, min_usable_partitions=126)
    assert few_partitions["n_complete_dates"] == 18 and few_partitions["n_usable"] == 56
    assert isnan(few_partitions["pbo"])


def test_cscv_temporal_stability_decimal_reference(reference):
    for case in reference["stability"]:
        s, purge, embargo, min_dates, min_usable = case["params"]
        values = readonly(case["input"])
        before = values.tobytes()
        actual = p2.cscv_nonpositive_fraction(values, S=s, purge=purge, embargo=embargo,
                                              min_complete_dates=min_dates, min_usable_partitions=min_usable)
        for key, value in case["output"].items():
            if value is None:
                assert isnan(actual[key])
            else:
                assert actual[key] == pytest.approx(value, abs=1e-9, rel=0)
        assert values.tobytes() == before


def test_stationary_bootstrap_inference_against_fixed_path_oracle(monkeypatch, reference):
    data = reference["bootstrap"]
    paths = np.asarray(data["paths"], dtype=np.int64)
    paths.setflags(write=False)
    settings = p2.Bootstrap(bootstrap_reps=len(paths))

    def fixed_draws(n, *, n_boot, avg_block_len, horizon_floor, seed):
        assert paths.shape == (n_boot, n)
        assert (avg_block_len, horizon_floor, seed) == (10, 5, 20260527)
        return inference.StationaryBootstrapResult(paths, n, n_boot, avg_block_len, horizon_floor, seed)

    monkeypatch.setattr(inference, "whole_date_stationary_bootstrap", fixed_draws)
    monkeypatch.setattr(p2, "whole_date_stationary_bootstrap", fixed_draws)
    columns = readonly(data["input"]).T
    before = columns.tobytes()
    names = ("one", "two", "three", "four")
    rw, spa, n = p2.joint_pvalues(columns, names, settings)
    expected = data["output"]
    assert n == len(columns)
    assert tuple(rw.values()) == pytest.approx(expected["rw"], abs=1e-9)
    assert tuple(spa.values()) == pytest.approx(expected["spa"], abs=1e-9)

    real, control, mirror, zero_baseline = columns.T
    events = tuple(row("A", i, arm, val - zero_baseline[i], family=VP)
                   for i in range(n)
                   for arm, val in ((p2.REAL, real[i]), (TRANSFER, control[i]), (MIRROR, mirror[i])))
    mcs = p2.family_mcs(events, VP, settings, alpha=0.3)
    assert tuple(mcs["p_values"]) == (p2.REAL, TRANSFER, p2.ZERO_NULL)
    assert tuple(mcs["p_values"].values()) == pytest.approx(expected["mcs"], abs=1e-9)
    assert mcs["included"] == tuple(tuple(mcs["p_values"])[i] for i in expected["mcs_included"])
    assert mcs["strict_margin"] == pytest.approx(np.min(np.mean(columns[:, [0]] - columns[:, (1, 3)], axis=0)))
    assert mcs["pass"]
    assert mcs["eliminates_all_comparators"]
    assert columns.tobytes() == before and not columns.flags.writeable


@pytest.mark.parametrize("remaining, passes, eliminates_all", (
    ((p2.REAL, TRANSFER), False, False),
    ((p2.REAL, p2.ZERO_NULL), False, False),
    ((p2.REAL,), True, True),
    ((TRANSFER,), False, False),
))
@pytest.mark.parametrize("family", p2.PRIMARY_FAMILIES)
def test_mcs_gate_requires_exclusion_of_transfer_and_zero(monkeypatch, remaining, passes, eliminates_all, family):
    def confidence_set(losses, *, model_names, **_):
        assert model_names == (p2.REAL, TRANSFER, p2.ZERO_NULL)
        expected_real = -(1 + np.arange(4) * 0.01)
        np.testing.assert_allclose(losses[:, 0], expected_real, atol=1e-9, rtol=0)
        assert np.all(losses[:, 0] < losses[:, 1:].min(axis=1))
        return SimpleNamespace(included_names=remaining, p_values={name: 1.0 for name in model_names})

    monkeypatch.setattr(p2, "model_confidence_set", confidence_set)
    records = tuple(row("A", i, arm, value + i * 0.01, family=family)
                    for i in range(4) for arm, value in ((p2.REAL, 1), (TRANSFER, 0.1)))
    records += (row("A", 0, MIRROR, 10, family=family), row("B", 2, p2.REAL, 500, family=family),
                row("C", 2, TRANSFER, 500, family=family))
    result = p2.family_mcs(records, family)
    assert result["n_dates"] == len(p2.paired_daily(records)) == 4
    assert result["strict_margin"] > 0
    assert result["pass"] is passes
    assert result["eliminates_all_comparators"] is eliminates_all


def test_missing_and_degenerate_joint_support():
    matrix = readonly([[0.1, 0.0], [nan, 0.1], [0.1, nan], [0.1, 0.2], [0.1, 0.3]])
    rw, spa, n = p2.joint_pvalues(matrix, ("constant", "variable"), p2.Bootstrap(50))
    assert n == 3 and isnan(rw["constant"]) and all(isnan(v) for v in spa.values())
    mcs = p2.family_mcs((row("A", 0, p2.REAL, 10, family=VP),
                         row("B", 0, TRANSFER, -10, family=VP)), VP)
    assert mcs["n_dates"] == 0 and not mcs["pass"] and isnan(mcs["strict_margin"])


def test_real_only_economics_and_block_boundaries(reference):
    raw = reference["net"]["input"]
    records = tuple(row(symbol, day, arm, net2=nan if n2 is None else n2,
                        net4=nan if n4 is None else n4, atr=atr, wsd=wsd, gross=gross)
                    for symbol, day, arm, n2, n4, atr, wsd, gross in raw)
    actual = p2.real_net(records)
    for key, expected in reference["net"]["output"].items():
        assert actual[key] == pytest.approx(expected, abs=1e-9)
    assert actual["n_dates_2bps"] == 2 and actual["n_dates_4bps"] == 1
    assert not actual["atr_ambiguity_lt_threshold"] and not actual["wsd_ambiguity_lt_threshold"]
    assert actual["promotion_gate"] is False and actual["ambiguity_policy"] == "STOP-FIRST"
    boundary = tuple(row("A", i, p2.REAL, atr=i == 0) for i in range(20))
    assert p2.real_net(boundary)["atr_ambiguity_lt_threshold"] is False
    assert p2.real_net(boundary + (row("A", 20, p2.REAL, atr=False),))["atr_ambiguity_lt_threshold"] is True
    assert [p2.block_of_bucket(b) for b in (0, 25, 26, 51, 52, 77)] == [0, 0, 1, 1, 2, 2]
    assert [p2.block_of_bucket(b, 65) for b in range(0, 78, 13)] == list(range(6))


@pytest.mark.parametrize("name", (
    "pearson_three", "heavy_tail", "one_trial", "oos_96", "insufficient", "constant", "near_singular",
))
def test_deflated_sharpe_ratio_against_decimal(reference, name):
    case = reference["dsr"][name]
    returns = readonly(case["returns"])
    trial_sharpes = None if case["trial_sharpes"] is None else readonly(case["trial_sharpes"])
    before = returns.tobytes()
    pool_before = None if trial_sharpes is None else trial_sharpes.tobytes()
    result = p2.deflated_sharpe_ratio(returns, n_trials_m=case["trials"], trial_sharpes=trial_sharpes)
    actual = asdict(result)
    for key, expected in case["output"].items():
        if expected is None:
            assert isnan(actual[key]), key
        elif type(expected) is float and expected != 0.0 and abs(expected) < 1e-6:
            assert actual[key] == pytest.approx(expected, rel=1e-9, abs=0), key
        elif type(expected) is float:
            assert actual[key] == pytest.approx(expected, rel=0, abs=1e-9), key
        else:
            assert actual[key] == expected, key
    if name == "pearson_three":
        assert result.kurtosis_pearson == pytest.approx(3.0)
    if name in ("heavy_tail", "oos_96"):
        assert result.kurtosis_pearson > 3
    if name == "one_trial":
        assert result.sharpe_benchmark_sr_star == 0.0
    if name == "near_singular":
        assert result.status == "DSR_NOT_EVALUABLE" and abs(result.inside_var) <= 1e-12
    assert returns.tobytes() == before and not returns.flags.writeable
    if trial_sharpes is not None:
        assert trial_sharpes.tobytes() == pool_before and not trial_sharpes.flags.writeable


def _promotion_inputs(spec):
    dm = p2.dm_hac([0.05, 0.06, 0.07])
    gates = dict.fromkeys(spec["part_a"]["p_values"], 0.02)
    panels = {
        spec["primary_universe"]: {
            "families": {
                family: {
                    "part_a": {"dm": dm, "pass": True, **gates},
                    "part_b": {"pass": True, "strict_margin": 0.01},
                    "part_c": {"pass": True, "temporal_stability": {"nonpositive_fraction": 0.05}},
                    "intra_family_pbo": {"pbo": nan},
                    "part_d": {"promotion_gate": False, "net_2bps": 0.01},
                } for family in spec["families"]
            },
        },
    }
    for name in spec["guardrails"]:
        panels[name] = {"families": {family: {"part_a": {"dm": dm}} for family in spec["families"]}}
    return panels


@pytest.mark.parametrize("perturbation, aggregate, orb_verdict", (
    ("none", "PROMOTE", "PROMOTE_FAMILY"),
    ("one_rejected", "MIXED", "REJECT_FAMILY"),
    ("all_rejected", "REJECT", "REJECT_FAMILY"),
    ("all_part_d_failed", "PROMOTE", "PROMOTE_FAMILY"),
    ("spy_negative", "PROMOTE", "PROMOTE_FAMILY"),
    ("spy_zero", "PROMOTE", "PROMOTE_FAMILY"),
    ("qqq_nonfinite", "PROMOTE", "PROMOTE_FAMILY"),
    ("both_etfs_nonpositive", "MIXED", "MIXED_FAMILY"),
    ("index_zero", "MIXED", "MIXED_FAMILY"),
    ("etf_verdict_unknown", "NOT_EVALUABLE", "NOT_EVALUABLE"),
    ("index_nonfinite", "NOT_EVALUABLE", "NOT_EVALUABLE"),
    ("temporal_gate_failed", "MIXED", "MIXED_FAMILY"),
))
def test_promotion_decision(perturbation, aggregate, orb_verdict):
    spec = runner.read_frozen_prereg()
    panels = _promotion_inputs(spec)
    primary = panels["US_FULL"]["families"]
    if perturbation == "one_rejected":
        primary[ORB]["part_a"]["pass"] = False
    elif perturbation == "all_rejected":
        for report in primary.values():
            report["part_a"]["pass"] = False
    elif perturbation == "all_part_d_failed":
        for report in primary.values():
            report["part_d"]["net_2bps"] = nan
    elif perturbation == "temporal_gate_failed":
        primary[ORB]["part_c"] = {"pass": False, "temporal_stability": {"nonpositive_fraction": 0.1}}
    else:
        edits = {"spy_negative": (("SPY", -0.01),), "spy_zero": (("SPY", 0.0),),
                 "qqq_nonfinite": (("QQQ", nan),), "both_etfs_nonpositive": (("SPY", -0.01), ("QQQ", 0.0)),
                 "index_zero": (("US_INDEX", 0.0),), "index_nonfinite": (("US_INDEX", nan),),
                 "etf_verdict_unknown": (("SPY", -0.01), ("QQQ", nan))}
        for symbol, mean in edits.get(perturbation, ()):
            a = panels[symbol]["families"][ORB]["part_a"]
            a["dm"] = replace(a["dm"], mean_delta_wsd=mean)
    verdict = runner.promotion_decision(panels, spec)
    assert verdict["verdict"] == aggregate
    assert verdict["families"][ORB] == orb_verdict
    assert set(verdict["families"]) == set(spec["families"])


@pytest.mark.parametrize("metric", (
    "mean_delta_wsd", "p_dm_hac", "p_holm_k4", "p_rw_k4", "p_spa_k4",
    "strict_margin", "nonpositive_fraction",
))
def test_promotion_requires_each_finite_primary_metric(metric):
    spec = runner.read_frozen_prereg()
    panels = _promotion_inputs(spec)
    primary = panels["US_FULL"]["families"][ORB]
    if metric == "mean_delta_wsd":
        primary["part_a"]["dm"] = replace(primary["part_a"]["dm"], mean_delta_wsd=nan)
    elif metric in spec["part_a"]["p_values"]:
        primary["part_a"][metric] = nan
    elif metric == "nonpositive_fraction":
        primary["part_c"]["temporal_stability"][metric] = nan
    else:
        primary["part_b"][metric] = nan
    decision = runner.promotion_decision(panels, spec)
    assert decision["verdict"] == decision["families"][ORB] == "NOT_EVALUABLE"


def test_dsr_trial_pool_requires_ten_finite_dates():
    dates = tuple(BASE + timedelta(days=i) for i in range(10))
    records = tuple(row("SPY", i, p2.REAL, net2=float(i + 1) if i < 9 else nan, net4=float(i + 1))
                    for i in range(10))
    sharpe = p2.panel_trial_sharpes(records, dates, min_obs=10)
    assert sharpe == pytest.approx((5.5 / np.sqrt(55 / 6),), rel=0, abs=1e-9)
    assert len(p2.panel_trial_sharpes(records, dates, min_obs=9)) == 2

    panel = p2.evaluate_panel(records, dates, gates=p2.Gates(require_cscv_gate=False))
    assert panel["dsr_trial_pool"] == {"n_trials_m": 24, "n_finite_trial_sharpes": 1}
    net = panel["families"][ORB]["part_d"]
    assert net["dsr_stats_2bps"].n_obs == 9 and net["dsr_stats_4bps"].n_obs == 10


def test_panel_stability_scope_and_shared_dsr_trial_grid():
    spec = runner.read_frozen_prereg()
    dates = tuple(BASE + timedelta(days=i) for i in range(12))
    rows = tuple(
        row("SPY", i, arm, value + i * slope, net2=0.12 + i * (0.01 + h * 0.001),
            net4=-0.02 + i * 0.005, family=f, horizon=h)
        for f in p2.PRIMARY_FAMILIES for h in p2.HORIZONS for i in range(len(dates))
        for arm, value, slope in ((p2.REAL, 0.8, 0.01), (TRANSFER, 0.03, 0.003), (MIRROR, 0.02, 0.002))
    )
    gates = runner._gates(spec)
    bootstrap = p2.Bootstrap(50)
    records_by_universe = {name: rows for name in ("US_FULL", "US_INDEX", "SPY", "QQQ", "ADR_DUAL")}
    reports = runner._evaluate_panels(records_by_universe, dates, spec, bootstrap, gates, binding=True)
    for name, result in reports.items():
        trial_count = 24 if name == "ADR_DUAL" else 96
        assert result["dsr_trial_pool"] == {"n_trials_m": trial_count, "n_finite_trial_sharpes": trial_count}
        a, c, d = (result["families"][ORB][f"part_{part}"] for part in "acd")
        assert a["pass"] and d["promotion_gate"] is False
        assert d["dsr_stats_2bps"].n_trials_m == d["dsr_stats_4bps"].n_trials_m == trial_count
        assert d["dsr_meets_reference"] == (d["dsr_2bps"] >= 0.95)
        stability = c["temporal_stability"]
        assert stability["min_complete_dates"] == 252 and stability["min_usable_partitions"] == 126
        assert isnan(stability["nonpositive_fraction"])
        assert isnan(result["families"][ORB]["intra_family_pbo"]["pbo"])
        assert isnan(result["global_pbo"]["pbo"])
        assert c["required"] is (name == "US_FULL")
        assert c["pass"] is (False if name == "US_FULL" else None)
        if name in spec["guardrails"]:
            assert result["families"][ORB]["guardrail_pass"] is True
            assert result["families"][ORB]["all_parts_pass"]
    assert reports["US_FULL"]["families"][ORB]["part_d"]["dsr_2bps"] != (
        reports["ADR_DUAL"]["families"][ORB]["part_d"]["dsr_2bps"]
    )


@pytest.fixture(scope="module")
def synthetic_db(tmp_path_factory):
    path = tmp_path_factory.mktemp("intraday-zones-p2") / "synthetic.duckdb"
    sessions = list(pit._nyse_calendar(pit.PILOT_END).items())[:85]
    seeds = [(day, ordinal, expected, start) for day, (ordinal, _, _, expected, start) in sessions]
    with pit.duckdb.connect(str(path)) as connection:
        connection.execute("CREATE TABLE sessions(day DATE, ordinal INTEGER, expected INTEGER, opens BIGINT)")
        connection.executemany("INSERT INTO sessions VALUES (?, ?, ?, ?)", seeds)
        connection.execute("""
            CREATE TABLE rth_5m AS
            WITH prices AS (
                SELECT day, ordinal, expected, opens, bucket, symbol,
                       100 + offset_val + ordinal * 0.09 + 0.65 * sin(ordinal * 0.19) AS base,
                       1.8 * sin((bucket - 1) / 3.3 + ordinal * 0.07 + offset_val) AS open_shift,
                       1.8 * sin(bucket / 3.3 + ordinal * 0.07 + offset_val) AS close_shift
                FROM sessions
                CROSS JOIN LATERAL range(expected) AS b(bucket)
                CROSS JOIN (VALUES ('SPY', 0), ('QQQ', 18)) AS c(symbol, offset_val)
            )
            SELECT symbol, day AS trade_date, opens + 300 * bucket AS time,
                   opens + 300 * (bucket + 1) AS effective_at_utc_s, bucket AS bucket_id,
                   base + open_shift AS open, base + close_shift AS close,
                   base + greatest(open_shift, close_shift) + 0.22 AS high,
                   base + least(open_shift, close_shift) - 0.21 AS low,
                   (100 + 12 * ((bucket + ordinal) % 17))::DOUBLE AS volume,
                   base + (open_shift + close_shift) / 2 AS vw, 1.0::DOUBLE AS m2_within,
                   1.0::DOUBLE AS price_split_factor, 1.0::DOUBLE AS split_ratio_on_trade_date, 'NO_SPLIT' AS split_status,
                   opens AS session_open_utc_s, opens + 300 * expected AS session_close_utc_s,
                   expected = 42 AS is_early_close, 5 AS n_source_minutes,
                   TRUE AS pit_eligible, TRUE AS is_quality_eligible
            FROM prices
        """)
    return path


def _event_bits(record):
    outcome = record.outcome
    values = (outcome.r_bounce_wsd, outcome.r_bounce_net_2bps, outcome.r_bounce_net_4bps,
              outcome.atr.value, outcome.wsd.value)
    ids = asdict(record)
    del ids["outcome"]
    return (ids, tuple(None if isnan(v) else pack(">d", v) for v in values),
            outcome.atr.is_ambiguous, outcome.wsd.is_ambiguous)


def test_smoke_duckdb_and_parallel_determinism(monkeypatch, synthetic_db, capsys, tmp_path):
    monkeypatch.setattr(pit, "PILOT_CATALOG", synthetic_db)
    seen = []
    loader = pit.load_rth_5m

    def record_load(*args, **kwargs):
        seen.append(kwargs)
        return loader(*args, **kwargs)

    monkeypatch.setattr(pit, "load_rth_5m", record_load)
    kwargs = ("--mode", "smoke", "--catalog", str(synthetic_db), "--symbols", "QQQ", "SPY")
    assert runner.main(list(kwargs)) == 0
    serial = capsys.readouterr().out
    assert runner.main([*kwargs, "--workers", "2"]) == 0
    assert capsys.readouterr().out == serial
    assert seen == [dict(start=pit.PILOT_START, end=pit.PILOT_END, as_of_utc_s=pit.PILOT_LAST_CLOSE)] * 2
    report = json.loads(serial, parse_constant=lambda constant: pytest.fail(f"Invalid JSON constant {constant}"))
    assert report["bootstrap_reps"] == 50 and report["mode"] == "smoke"
    assert report["gating_universe"] is None and report["event_count"] > 100
    assert report["decision"]["binding"] is False and report["decision"]["verdict"] == "NOT_EVALUABLE"
    panel = report["panels"]["SMOKE"]
    assert panel["dsr_trial_pool"]["n_trials_m"] == 24
    assert panel["families"][ORB]["part_c"]["required"] is False
    assert panel["families"][ORB]["part_c"]["temporal_stability"]["min_complete_dates"] == 252
    assert panel["families"][ORB]["part_c"]["temporal_stability"]["min_usable_partitions"] == 126
    assert panel["global_pbo"]["n_configs"] == 12 and panel["global_pbo"]["n_partitions"] == 252
    assert panel["n_joint_dates_k4"] >= 4
    assert panel["families"][ORB]["intra_family_pbo"]["n_configs"] == 9
    assert panel["families"][ORB]["part_d"]["n_dates_2bps"] > 0
    assert set(report["non_gating"]["horizons"]["cells"]) == {f"{f}:{h}" for f in p2.PRIMARY_FAMILIES for h in (3, 12)}

    inputs = loader(synthetic_db, ("QQQ", "SPY"))
    assert report["holdout_access"] is False and report["oos_access"] is False
    assert report["max_loaded_trade_date"] == max(s.trade_date for seq in inputs.values() for s in seq).isoformat()
    assert report["max_loaded_effective_utc_s"] == max(
        bar.time + pit.BAR_S for seq in inputs.values() for s in seq for bar in s.bars
    )
    assert '"holdout_window"' not in serial
    assert set(report["non_gating"]["blocks"]) == {"130", "65"}
    assert set(report["non_gating"]["blocks"]["130"]) == {"0", "1", "2"}
    assert "mirror_replication" in report["non_gating"]
    _check_written_artifacts(report, serial, tmp_path)
    original = {symbol: tuple(asdict(s) for s in seq) for symbol, seq in inputs.items()}
    one = tuple(map(_event_bits, p2.score_sessions(inputs)))
    two = tuple(map(_event_bits, p2.score_sessions(dict(reversed(tuple(inputs.items()))), workers=2)))
    assert one == two
    assert original == {symbol: tuple(asdict(s) for s in seq) for symbol, seq in inputs.items()}


def _compare_prefixes(catalog, full, cuts):
    full_events = p2.score_symbol(full)
    assert full_events
    for ordinal, bucket in cuts:
        target = full[ordinal]
        clock = target.bars[bucket].time + pit.BAR_S
        partial = pit.load_rth_5m(catalog, (target.symbol,), end=target.trade_date, as_of_utc_s=clock)[target.symbol]
        expected = tuple(_event_bits(r) for r in full_events if r.available_at_utc_s <= clock)
        assert tuple(map(_event_bits, p2.score_symbol(partial))) == expected


def test_causal_truncation_synthetic_and_real_pilot(monkeypatch, synthetic_db):
    real_catalog = pit.PILOT_CATALOG
    cuts = ((37, 34), (46, 63), (57, 75), (65, 5), (77, 54))
    pilot = pit.load_rth_5m(real_catalog, ("SPY",), end=date(2021, 5, 20))["SPY"]
    _compare_prefixes(real_catalog, pilot, cuts)
    monkeypatch.setattr(pit, "PILOT_CATALOG", synthetic_db)
    synthetic = pit.load_rth_5m(synthetic_db, ("SPY",))["SPY"]
    _compare_prefixes(synthetic_db, synthetic, cuts)


def _check_written_artifacts(report, serial, tmp_path):
    def digest(payload):
        canonical = json.dumps(payload, allow_nan=False, separators=(",", ":"), sort_keys=True)
        return sha256(canonical.encode("utf-8")).hexdigest()

    payload = dict(report)
    assert payload.pop("report_sha256") == digest(payload)
    assert all(len(bytes.fromhex(report[name])) == 32 for name in ("data_sha256", "code_sha"))
    report_path = tmp_path / "reports/v2_3_oos_report.json"
    ledger_path = tmp_path / "ledger/v2_3_oos_ledger.jsonl"
    runner.write_oos_artifacts(report, report_path=report_path, ledger_path=ledger_path)
    assert report_path.read_bytes() == serial.encode("utf-8")
    ledger = ledger_path.read_bytes()
    assert b"\r" not in ledger and ledger.endswith(b"\n") and b'"holdout_window"' not in ledger
    rows = [json.loads(line) for line in ledger.splitlines()]
    # 4 primary, 8 alternate horizons, 2 mirror, 8 barriers, 36 blocks,
    # 12 regime, 8 exclusions and 2 overnight gap contrasts.
    assert len({tuple(row["contrast_path"]) for row in rows}) == len(rows) == 80
    for entry in rows:
        assert entry["report_sha256"] == report["report_sha256"]
        assert entry["data_sha256"] == report["data_sha256"] and entry["code_sha"] == report["code_sha"]
        actual = report
        for key in entry["contrast_path"]:
            actual = actual[key]
        assert entry["contrast"] == actual and entry["contrast_sha256"] == digest(actual)
    with pytest.raises(FileExistsError):
        runner.write_oos_artifacts(report, report_path=report_path, ledger_path=ledger_path)
    assert report_path.read_bytes() == serial.encode("utf-8") and ledger_path.read_bytes() == ledger
    report_path.unlink()
    with pytest.raises(FileExistsError):
        runner.write_oos_artifacts(report, report_path=report_path, ledger_path=ledger_path)
    assert not report_path.exists() and ledger_path.read_bytes() == ledger


def test_strict_report_round_trip():
    report = runner.seal_report({"holdout_access": False, "missing": nan,
                                 "limits": [float("inf"), -float("inf")]})
    raw = json.dumps(report, allow_nan=False, sort_keys=True)
    assert json.loads(raw) == report
    assert report["missing"] is None and report["limits"] == [None, None]
    assert runner.seal_report(report) == report
    with pytest.raises(ValueError, match="forbidden"):
        runner.seal_report({"holdout_access": False, "config": {"holdout_window": "sealed"}})
    with pytest.raises(ValueError, match="false"):
        runner.seal_report({"holdout_access": True})


def test_split_cut_uses_market_index_and_symbol():
    first = pit.Session("A", BASE, 100, 78, (), split_status="SAFE_VERIFIED")
    other = pit.Session("B", BASE, 100, 78, ())
    assert p2.split_neighbor_keys({"A": (first,), "B": (other,)}) == {("A", 99), ("A", 100), ("A", 101)}


def test_manifest_authenticates_before_oos_loading(monkeypatch, tmp_path, synthetic_db):
    raw = runner.PREREG_PATH.read_bytes()
    spec = runner.read_frozen_prereg()
    assert b"\r" not in raw and spec["holdout_access"] is False
    assert spec["families"] == list(p2.PRIMARY_FAMILIES)
    altered = tmp_path / "tampered.yaml"
    altered.write_bytes(raw + b"\n")

    def forbidden(*_args, **_kwargs):
        pytest.fail("PIT loader called for a tampered manifest")

    monkeypatch.setattr(pit, "load_rth_5m", forbidden)
    with pytest.raises(ValueError, match="SHA-256"):
        runner.run_validation(synthetic_db, mode="oos", manifest=altered)


def test_frozen_oos_wiring_stops_at_loader_boundary(monkeypatch, synthetic_db):
    class StopAtLoader(Exception):
        pass

    def inspect_arguments(catalog, symbols, *, start, end, as_of_utc_s):
        assert catalog == synthetic_db
        assert len(symbols) == len(set(symbols)) == 56
        assert {"META", "SPY", "QQQ", "ATVI", "TSM"} <= set(symbols)
        assert (start, end, as_of_utc_s) == (pit.PILOT_START, pit.MAX_PIT_DATE, pit.MAX_PIT_UTC_S)
        raise StopAtLoader

    monkeypatch.setattr(pit, "load_rth_5m", inspect_arguments)
    with pytest.raises(StopAtLoader):
        runner.run_validation(synthetic_db, mode="oos")


@pytest.mark.parametrize("kwargs", ({"end": date(2026, 5, 28)}, {"as_of_utc_s": 1779912001}))
def test_holdout_rejected_before_catalog_access(monkeypatch, kwargs):
    def forbidden(*_args, **_kwargs):
        pytest.fail("DuckDB was opened for a forbidden request")

    monkeypatch.setattr(pit.duckdb, "connect", forbidden)
    with pytest.raises(pit.HoldoutBarrierBreachError):
        pit.load_rth_5m(pit.PILOT_CATALOG, ("SPY",), **kwargs)


def test_post_query_pit_gate_fails_closed(monkeypatch):
    start = pit._nyse_calendar(pit.PILOT_START)[pit.PILOT_START][4]
    fabricated = ("SPY", pit.PILOT_START, start, start + 300, 0, 100., 101., 99., 100., 50., 100., 0.,
                  1., 1., "NO_SPLIT", start, start + 299, False, 5)

    class FakeCatalog:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def execute(self, *_):
            return self

        def fetchmany(self, _):
            return [fabricated]

    monkeypatch.setattr(pit.duckdb, "connect", lambda *_args, **_kwargs: FakeCatalog())
    with pytest.raises(pit.HoldoutBarrierBreachError, match="effective UTC cutoff"):
        pit.load_rth_5m(pit.PILOT_CATALOG, ("SPY",), end=pit.PILOT_START)
