"""Independent analytic oracles and fixed-seed offline DGPs for F3-12.

No fixture/data files are read or written. Decimal batch moments, hand-computed
intervals and explicit response DGPs are independent of the production engines.
"""
from __future__ import annotations

import copy
import json
import math
from dataclasses import asdict, replace
from decimal import Decimal, localcontext
from fractions import Fraction

import numpy as np
import pytest
from validation_harness.causal import causal_replay_and_truncation_test
from validation_harness.placebos import SpatialZone, compute_union_spatial_coverage

from structural_context.kde_confluence import build_kde_confluence_zones, compute_union_coverage
from structural_context.structural_zones import (
    CandidateLevel, DerivativesWallSnapshot, ZoneInterval, adapt_derivatives_wall_levels,
    compute_causal_avwap_levels, compute_causal_price_structure_levels,
    compute_causal_volume_profile_levels, valid_scale, validate_inputs,
)
from structural_context.zone_event_study import (
    _matched_placebos, compute_zone_reaction_metrics, evaluate_zones_against_placebos,
    extract_zone_touch_events, run_ablation_and_regime_study,
)


def bar(i, close, low=None, high=None, volume=1.0, opening=None):
    return {"time": 1577836800 + i * 86400, "open": close if opening is None else opening,
            "high": close if high is None else high, "low": close if low is None else low,
            "close": close, "volume": volume}


def zone(i, low, high, pillars=("PRICE_STRUCTURE",)):
    return ZoneInterval(low, high, (low + high) / 2, 1.0, pillars, float(len(pillars)), i)


def causal_fixture(n=110):
    rng = np.random.default_rng(1203)
    close = 100 + np.cumsum(rng.normal(0, 1, n))
    bars = [bar(i, float(c), float(c - .4), float(c + .7), float((i % 7) * 10))
            for i, c in enumerate(close)]
    walls = [None] + [DerivativesWallSnapshot(i - 1, i, i, call_wall=float(close[i - 1] + 1))
                      for i in range(1, n)]
    return bars, [1.0] * n, walls


def all_snapshots(bars, scale, walls):
    pillars = [compute_causal_volume_profile_levels(bars, scale, window=12, n_bins=10),
               compute_causal_avwap_levels(bars, scale),
               compute_causal_price_structure_levels(bars, scale, k=2),
               adapt_derivatives_wall_levels(bars, scale, walls)]
    merged = [sum((p[t] for p in pillars), []) for t in range(len(bars))]
    return pillars + [build_kde_confluence_zones(merged, scale)]


def test_causal_truncation_exact_zero_vp_avwap_structure_and_kde():
    bars, scale, walls = causal_fixture()
    original = copy.deepcopy((bars, scale, walls))
    full = all_snapshots(bars, scale, walls)
    for cut in (9, 25, 61, 90):
        prefix = all_snapshots(bars[:cut], scale[:cut], walls[:cut])
        changed, changed_scale, changed_walls = copy.deepcopy((bars, scale, walls))
        for i in range(cut, len(bars)):
            changed[i] = bar(i, 1e6 + i, 1e6 - i, 1e6 + 2 * i, 1e12)
            changed_scale[i] = 1e3
            changed_walls[i] = DerivativesWallSnapshot(i - 1, i, i, put_wall=1e9)
        perturbed = all_snapshots(changed, changed_scale, changed_walls)
        for complete, truncated, future_changed in zip(full, prefix, perturbed):
            assert complete[:cut] == truncated == future_changed[:cut]

    # Harness numeric checks supplement exact full-object comparisons above.
    def numeric(rows):
        outputs = all_snapshots(rows, [1.0] * len(rows), walls[:len(rows)])
        return np.array([[len(output[t]), math.fsum(
            c.price if isinstance(c, CandidateLevel) else c.center for c in output[t])]
                         for t in range(len(rows)) for output in outputs]).reshape(len(rows), -1)
    replay = causal_replay_and_truncation_test(
        numeric, bars, [9, 25, 61, 90], tol=0.0,
        perturb_future_fn=lambda rows, cut: rows[:cut] + [bar(i, 1e8 + i) for i in range(cut, len(rows))])
    assert replay.passed and replay.max_abs_diff == 0.0
    assert (bars, scale, walls) == original
    kinds = {c.kind for row in full[2] for c in row}
    assert {"SWING_HIGH", "SWING_LOW", "SWEEP_HIGH", "SWEEP_LOW"}.issubset(kinds)
    assert any(kind.startswith("FVG_") for kind in kinds)


def test_unconfirmed_swing_and_plus_one_bar_leak_caught_deterministically():
    bars = [bar(i, p) for i, p in enumerate([1, 2, 5, 3, 2, 4, 1, 3])]
    levels = compute_causal_price_structure_levels(bars, [1.] * len(bars), k=2)
    assert not any(c.kind == "SWING_HIGH" for row in levels[:4] for c in row)
    pivot = next(c for c in levels[4] if c.kind == "SWING_HIGH")
    assert pivot.price == 5 and pivot.confirmed_at_idx == 4 and pivot.metadata["pivot_idx"] == 2

    def leaky(x):
        return np.array([x[min(i + 1, len(x) - 1)] for i in range(len(x))])
    failure = causal_replay_and_truncation_test(leaky, np.arange(20.), [4, 9, 15], tol=0.)
    assert not failure.passed and failure.failed_cuts == (4, 9, 15)
    assert failure.max_abs_diff == 1.0

    # Independent FVG lifecycle: [2,4] -> [2,3] -> filled; no retrospective edits.
    fvg_bars = [bar(0, 1, 0, 2), bar(1, 3, 2, 4), bar(2, 5, 4, 6),
                bar(3, 4, 3, 5), bar(4, 2, 1, 4)]
    fvg = compute_causal_price_structure_levels(fvg_bars, [1.] * 5, k=1)
    original = [c for c in fvg[2] if c.kind == "FVG_BULL_CENTER"][0]
    reduced = [c for c in fvg[3] if c.kind == "FVG_BULL_CENTER"][0]
    assert (original.metadata["low"], original.metadata["high"], original.price) == (2, 4, 3)
    assert (reduced.metadata["low"], reduced.metadata["high"], reduced.price) == (2, 3, 2.5)
    assert not any(c.metadata.get("created_idx") == 2 for c in fvg[4])


def test_union_coverage_exact_interval_math_and_matched_placebo_parity():
    zones = [zone(0, 101, 103), zone(0, 102, 104), zone(0, 95, 96)]
    # Independent rational lengths: union [95,96] + [101,104] has width 4.
    assert compute_union_coverage(zones, (90, 110)) == float(Fraction(4, 20))
    assert compute_union_coverage(zones, (102, 105)) == float(Fraction(2, 3))
    assert compute_union_coverage(zones, (90, 110), pillars=["DERIVATIVES"]) == 0
    replicas, diag = _matched_placebos(zones, spot=100, scale=2, reference_range=(90, 110),
                                       n_replicas=12, max_attempts=512, seed=42, distance_atr_tol=3)
    assert diag["reason"] == "OK" and len(replicas) == 12
    for replica in replicas:
        assert abs(compute_union_coverage(replica, (90, 110)) - .2) <= 1e-9
        assert all(90 <= z.low <= z.high <= 110 for z in replica)
        intervals = sorted((z.low, z.high) for z in replica)
        assert all(a[1] <= b[0] + 1e-9 for a, b in zip(intervals, intervals[1:]))
    assert (replicas, diag) == _matched_placebos(
        zones, spot=100, scale=2, reference_range=(90, 110), n_replicas=12,
        max_attempts=512, seed=42, distance_atr_tol=3)
    # Widening cannot earn an unmatched geometric advantage.
    saturated = [zone(0, 90, 110)]
    impossible, reason = _matched_placebos(saturated, spot=100, scale=2, reference_range=(90, 110),
                                           n_replicas=4, max_attempts=64, seed=42, distance_atr_tol=.5)
    assert impossible == [] and reason["unmatched_rate"] > .15
    assert reason["reason"] == "EXCESSIVE_UNMATCHED_PLACEBO_RATE"


def planted_fixture(episodes=700, two_regimes=False):
    """Exogenous barriers and independent approach distances.

    Prices react ONLY within 0.10 of a known barrier. Other locations receive an
    independent fair +/- shock of the identical magnitude distribution. Signal
    dates have randomized spacing, so a calendar shift cannot keep episode phase.
    Every source decision uses information already declared at that close.
    """
    rng = np.random.default_rng(12345)
    bars, candidates, regimes = [], [], []
    for episode in range(episodes):
        regime = "GAMMA_POS" if not two_regimes or episode % 2 == 0 else "GAMMA_NEG"
        direction = int(rng.choice([-1, 1]))
        base = float(rng.uniform(95, 105))
        distance = float(rng.uniform(.1, 1.1))
        magnitude = float(rng.uniform(.8, 1.2))
        noise_sign = int(rng.choice([-1, 1]))
        barrier = base - direction * .5
        touch = base - direction * distance
        near_barrier = abs(distance - .5) <= .10
        response = (1 if regime == "GAMMA_POS" else -1) if near_barrier else noise_sign
        closes = [base, touch, touch + direction * response * magnitude]
        closes.extend(float(base + rng.normal(0, .2)) for _ in range(int(rng.integers(2, 7))))
        start = len(bars)
        for j, close in enumerate(closes):
            i = len(bars)
            bars.append(bar(i, close, close - .025, close + .025))
            regimes.append(regime)
            # A second pillar supplies the SAME exogenous level, not extra geometry.
            candidates.append([CandidateLevel(barrier, p, "PLANTED_BARRIER", 1., i)
                               for p in ("DERIVATIVES", "PRICE_STRUCTURE")] if j == 0 else [])
        assert start < len(bars)
    scale = [1.] * len(bars)
    zones = build_kde_confluence_zones(candidates, scale, bw_mult=.06)
    return bars, candidates, scale, zones, regimes


EVAL = dict(horizons=(1,), metrics=("bounce_flag", "MFE_norm"), n_replicas=4,
            n_shifts=399, n_boot=399, mre=.4, sigma_ex_ante=.5, seed=42)


def test_planted_structural_barrier_beats_matched_placebo_and_circular_shift():
    bars, candidates, scale, zones, _ = planted_fixture()
    result = evaluate_zones_against_placebos(bars, zones, scale, **EVAL)
    json.dumps(result, allow_nan=False)
    assert result["verdict"] == "REJECT_NULL"
    for metric in ("bounce_flag", "MFE_norm"):
        for control in ("MATCHED_PLACEBO", "CIRCULAR_SHIFT"):
            comparison = result["comparisons"][f"H1/{metric}/{control}"]
            assert comparison["mean_real"] > comparison["mean_control"]
            assert comparison["verdict"] == "REJECT_NULL", comparison
    assert result["comparisons"]["H1/bounce_flag/MATCHED_PLACEBO"]["mean_real"] > .90
    assert all(d["reason"] == "OK" for d in result["geometry"])
    assert result["inference"]["spa"]["p_consistent"] < .05
    assert result["inference"]["fdr"]["execution_authorized"] is False
    assert not result["used_sealed_holdout"] and not result["is_holdout_consumed"]
    assert candidates  # Fixture is passed through the actual KDE motor.


def test_pure_random_walk_no_false_positive_against_matched_placebo():
    rng = np.random.default_rng(2026)
    close = 100 * np.exp(np.cumsum(rng.normal(0, .008, 5000)))
    bars = [bar(i, float(c), float(c * .999), float(c * 1.001)) for i, c in enumerate(close)]
    scale = [.008 * float(c) for c in close]
    directions = rng.choice([-1, 1], len(bars))
    # Each reference uses the previous close; future innovations are independent.
    candidates = [[]] + [[CandidateLevel(float(close[i - 1] + directions[i] * .6 * scale[i - 1]),
                                        "PRICE_STRUCTURE", "PREVIOUS_BAR_REFERENCE", 1., i)]
                          for i in range(1, len(bars))]
    zones = build_kde_confluence_zones(candidates, scale, bw_mult=.06)
    result = evaluate_zones_against_placebos(bars, zones, scale, **EVAL)
    assert result["verdict"] != "REJECT_NULL"
    assert all(c["verdict"] != "REJECT_NULL" for c in result["comparisons"].values())
    assert all(c["reason"] == "OK" for c in result["comparisons"].values())


def test_ablation_and_regime_conditioning_recovers_opposite_gamma_regimes():
    bars, candidates, scale, _, regimes = planted_fixture(episodes=1000, two_regimes=True)
    result = run_ablation_and_regime_study(
        bars, candidates, scale, regimes=regimes, kde_kwargs={"bw_mult": .06}, **EVAL)
    json.dumps(result, allow_nan=False)
    assert len(result["studies"]) == 9  # two singles + their pair, each ALL/POS/NEG
    for subset in ("PRICE_STRUCTURE", "DERIVATIVES", "PRICE_STRUCTURE+DERIVATIVES"):
        studies = result["studies"]
        all_regimes = studies[f"{subset}@ALL"]["comparisons"]["H1/bounce_flag/MATCHED_PLACEBO"]
        positive = studies[f"{subset}@GAMMA_POS"]["comparisons"]["H1/bounce_flag/MATCHED_PLACEBO"]
        negative = studies[f"{subset}@GAMMA_NEG"]["comparisons"]["H1/bounce_flag/MATCHED_PLACEBO"]
        assert abs(all_regimes["effect"]) < .15
        assert all_regimes["verdict"] == "DO_NOT_REJECT"
        assert positive["effect"] > .3 and positive["verdict"] == "REJECT_NULL"
        assert negative["effect"] < -.3 and negative["mean_real"] < .1
        assert studies[f"{subset}@GAMMA_POS"]["comparisons"][
            "H1/bounce_flag/CIRCULAR_SHIFT"]["verdict"] == "REJECT_NULL"
    assert result["inference"]["family_size"] == 36


def test_distant_anchor_flagging_empty_derivatives_and_edge_cases_strict_json():
    bars = [bar(i, p, volume=v) for i, (p, v) in enumerate([(10, 0), (10, 2), (10, 0), (30, 1)])]
    scale = [1.] * 4
    anchors = compute_causal_avwap_levels(bars, scale)
    assert anchors[0] == []
    assert all(c.is_distant_anchor == (abs(c.price - 30) > 3) for c in anchors[3])
    assert any(c.is_distant_anchor for c in anchors[3])
    assert adapt_derivatives_wall_levels(bars, scale) == [[], [], [], []]
    profiles = compute_causal_volume_profile_levels(bars, scale)
    assert profiles[0] == []
    assert all(c.price == 10 for c in profiles[1])
    candidates = [a + p for a, p in zip(anchors, profiles)]
    zones = build_kde_confluence_zones(candidates, scale)
    events = extract_zone_touch_events(bars, zones, scale)
    metrics = compute_zone_reaction_metrics(bars, events, scale)
    result = evaluate_zones_against_placebos(bars, zones, scale, mre=.2, sigma_ex_ante=1.,
                                             n_boot=19, n_shifts=19, n_replicas=2)
    assert result["verdict"] == "INCONCLUSIVE"
    study = run_ablation_and_regime_study(bars, [[] for _ in bars], scale,
                                         mre=.2, sigma_ex_ante=1., n_boot=19)
    for value in (events, metrics, result, study):
        json.dumps(value, allow_nan=False)
    assert compute_causal_volume_profile_levels([bar(0, 1, volume=0)], [1.]) == [[]]
    assert compute_causal_avwap_levels(bars, [math.nan] * 4) == [[], [], [], []]
    with pytest.raises(ValueError, match="PIT"):
        adapt_derivatives_wall_levels(bars, scale, [None, DerivativesWallSnapshot(0, 2, 1), None, None])
    with pytest.raises(ValueError, match="PREVIOUS_SESSION"):
        adapt_derivatives_wall_levels(bars, scale, [None, DerivativesWallSnapshot(
            0, 1, 1, source_trade_date="2020-01-02"), None, None])


def test_independent_profile_decimal_avwap_and_gaussian_oracles():
    # Hand profile: bin centers 0.5,1.5,2.5,3.5 with volumes 1,3,3,1.
    bars = [bar(0, 2, 0, 4, 4), bar(1, 2, 1, 2, 4)]
    profile = compute_causal_volume_profile_levels(bars, [1., 1.], n_bins=4)[1]
    expected = {"POC": 1.5, "VAL": 1., "VAH": 3.}
    for c in profile:
        if c.kind in expected:
            assert c.price == expected[c.kind]
    assert profile[0].metadata["total_volume"] == 8
    # Interior plateau -> single HVN at lower bin.
    assert [c.price for c in profile if c.kind == "HVN"] == [1.5]

    bars = [bar(i, p, p - 1, p + 2, v) for i, (p, v) in enumerate([(10, 1), (13, 2), (9, 3)])]
    with localcontext() as ctx:
        ctx.prec = 60
        prices = [(Decimal(str(b["high"])) + Decimal(str(b["low"])) + Decimal(str(b["close"]))) / 3
                  for b in bars]
        volumes = [Decimal(str(b["volume"])) for b in bars]
        mean = sum(p * v for p, v in zip(prices, volumes)) / sum(volumes)
        variance = sum(v * (p - mean) ** 2 for p, v in zip(prices, volumes)) / sum(volumes)
        sigma = variance.sqrt()
        actual = compute_causal_avwap_levels(bars, [1.] * 3, anchor_indices=(1,))[2]
        for c in actual:
            if c.metadata["anchor_kind"] == "YTD":
                assert abs(c.price - float(mean + c.metadata["sigma_multiple"] * sigma)) <= 1e-9
    # Session-year rollover: the new YTD is only the new year's observation.
    year_bars = [dict(bar(0, 10), trade_date="2020-12-31"), dict(bar(1, 50), trade_date="2021-01-01")]
    assert all(c.price == 50 for c in compute_causal_avwap_levels(year_bars, [1., 1.])[1])

    levels = [[CandidateLevel(100., p, "SAME_PRICE", 1., 0) for p in ("AVWAP", "PRICE_STRUCTURE")]]
    z = build_kde_confluence_zones(levels, [2.], bw_mult=.5)[0][0]
    assert (z.low, z.center, z.high, z.n_pillars, z.confluence_score) == (99., 100., 101., 2, 2.)
    assert abs(z.peak_density - 1 / math.sqrt(2 * math.pi)) < 1e-12
    assert build_kde_confluence_zones([list(reversed(levels[0]))], [2.], bw_mult=.5) == [[z]]
    filtered = build_kde_confluence_zones(levels, [2.], bw_mult=.5, pillars=["AVWAP"])[0][0]
    assert (filtered.low, filtered.high, filtered.n_pillars) == (99., 101., 1)


def test_event_reference_horizons_purging_embargo_and_opposite_approaches():
    bars = [bar(0, 12), bar(1, 10, 9, 11), bar(2, 13, 8, 14), bar(3, 14, 12, 15)]
    zones = [[zone(0, 9, 11)], [], [], []]
    scale = [2.] * 4
    events = extract_zone_touch_events(bars, zones, scale, non_overlap_bars=0)
    assert len(events) == 1 and events[0]["entry_price"] == 10
    metrics = compute_zone_reaction_metrics(bars, events, scale, horizons=(1, 2, 5))
    # Independent excursions from E=10, AFTER the touch bar: H1 max=14,min=8.
    assert [(r["MFE_norm"], r["MAE_norm"]) for r in metrics] == [(2., 1.), (2.5, 1.)]
    assert all(r["bounce_flag"] and not r["breakout_flag"] for r in metrics)
    assert compute_zone_reaction_metrics(bars, events, scale, horizons=(1, 2), embargoed_indices=(2,)) == []
    assert compute_zone_reaction_metrics(bars, events, scale, horizons=(2,), allowed_outcome_indices=(0, 1, 2)) == []
    reflected = [dict(b, open=20 - b["open"], high=20 - b["low"],
                      low=20 - b["high"], close=20 - b["close"]) for b in bars]
    reverse = extract_zone_touch_events(reflected, zones, scale, non_overlap_bars=0)
    assert reverse[0]["approach"] == "FROM_BELOW"
    opposite = compute_zone_reaction_metrics(reflected, reverse, scale, horizons=(1, 2))
    assert [(r["MFE_norm"], r["MAE_norm"]) for r in opposite] == [(2., 1.), (2.5, 1.)]
    broken = [bar(0, 12), bar(1, 10), bar(2, 8), bar(3, 7)]
    breakout = compute_zone_reaction_metrics(broken, events, scale, horizons=(1, 2))
    assert all(r["breakout_flag"] and not r["bounce_flag"] for r in breakout)


def test_validation_and_underpowered_gate_and_walkforward_json():
    assert valid_scale(1) and not valid_scale(0) and not valid_scale(math.nan)
    with pytest.raises(ValueError, match="seconds"):
        validate_inputs([dict(bar(0, 10), time=1577836800000)], [1.])
    with pytest.raises(ValueError):
        CandidateLevel(math.nan, "AVWAP", "BAD", 1., 0)
    with pytest.raises(ValueError):
        ZoneInterval(2, 1, 1, 0, (), 0, 0)
    with pytest.raises(ValueError):
        compute_causal_avwap_levels([bar(0, 10)], [1.], anchor_indices=(-1,))
    bars, candidates, scale, zones, _ = planted_fixture(episodes=60)
    result = evaluate_zones_against_placebos(
        bars, zones, scale, horizons=(1,), metrics=("MFE_norm",), mre=.00001,
        sigma_ex_ante=1., n_shifts=19, n_boot=19, n_replicas=2)
    assert result["verdict"] == "INCONCLUSIVE"
    assert all(c["verdict"] == "INCONCLUSIVE" for c in result["comparisons"].values())
    walk = run_ablation_and_regime_study(
        bars[:80], candidates[:80], scale[:80], mre=.4, sigma_ex_ante=.5,
        horizons=(1,), metrics=("MFE_norm",), n_shifts=9, n_boot=19, n_replicas=2,
        walkforward={"train_size": 20, "test_size": 20, "embargo_periods": 2})
    json.dumps(walk, allow_nan=False)
    assert walk["walkforward_folds"]
    for fold in walk["walkforward_folds"]:
        assert max(i + 2 for i in fold["train_indices"]) < fold["test_start"]


def test_placebo_overlap_retries_use_derived_seeds_without_relaxing_tolerances(monkeypatch):
    import structural_context.zone_event_study as study
    original = study.generate_matched_zone_placebos
    calls = []

    def adversarial_first_draw(*args, **kwargs):
        calls.append(dict(kwargs))
        proposal = original(*args, **kwargs)
        if len(calls) == 1:
            first = proposal.placebos[0]
            # Force overlap on the first draw. It must be rejected, even though
            # the proposal's per-source widths and match flags look valid.
            return replace(proposal, placebos=tuple(
                replace(p, price_low=first.price_low, price_high=first.price_high)
                for p in proposal.placebos))
        return proposal

    monkeypatch.setattr(study, "generate_matched_zone_placebos", adversarial_first_draw)
    replicas, diag = study._matched_placebos(
        [zone(0, 101, 101.2), zone(0, 102, 102.2)], spot=100, scale=1,
        reference_range=(95, 107), n_replicas=8, max_attempts=128, seed=123, distance_atr_tol=2)
    assert len(replicas) == 8 and diag["reason"] == "OK" and diag["attempts"] >= 9
    assert len({c["seed"] for c in calls}) == len(calls)
    assert all(c["search_bounds"] == (95, 107) and c["min_separation_atr"] == .25
               and c["distance_atr_tol"] == 2 and c["max_unmatched_rate"] == .15 for c in calls)
    for replica in replicas:
        assert abs(compute_union_coverage(replica, (95, 107)) - float(Fraction(1, 30))) < 1e-9


def test_gamma_negative_acceleration_has_significant_excess_breakouts():
    bars, _, scale, zones, regimes = planted_fixture(episodes=700, two_regimes=True)
    args = dict(EVAL, metrics=("breakout_flag",),
                eligible_signal_indices=[i for i, r in enumerate(regimes) if r == "GAMMA_NEG"])
    result = evaluate_zones_against_placebos(bars, zones, scale, **args)
    assert result["verdict"] == "REJECT_NULL"
    for comparison in result["comparisons"].values():
        assert comparison["reaction_type"] == "PENETRATION"
        assert comparison["mean_real"] > .9 and comparison["effect"] > .3
        assert comparison["verdict"] == "REJECT_NULL"


def test_independent_influence_contrast_empty_study_and_explicit_anchor():
    from structural_context.zone_event_study import _contrast
    real = np.array([[1, 1], [0, 0], [1, 0], [0, 0]], dtype=float)
    control = np.array([[0, 0], [1, 0], [0, 0], [1, 0]], dtype=float)
    daily, effect, mean_real, mean_control = _contrast(real, control, 1)
    assert (effect, mean_real, mean_control) == (.5, .5, 0.)
    assert np.array_equal(daily, [1.5, .5, -.5, .5])
    missing, *means = _contrast(np.zeros((4, 2)), control, 1)
    assert np.all(np.isnan(missing)) and all(math.isnan(x) for x in means)
    empty = evaluate_zones_against_placebos([], [], [], mre=.2, sigma_ex_ante=1.,
                                            horizons=(1,), n_replicas=1, n_shifts=9, n_boot=19)
    assert empty["verdict"] == "INCONCLUSIVE"
    json.dumps(empty, allow_nan=False)
    # The large first observation must not enter the explicit index-1 anchor.
    bars = [bar(0, 1e8, volume=1e6), bar(1, 10, volume=2), bar(2, 20, volume=3)]
    actual = compute_causal_avwap_levels(bars, [1.] * 3, anchor_indices=(1,))[2]
    expected_mean = 16.
    expected_sigma = math.sqrt((2 * 6 ** 2 + 3 * 4 ** 2) / 5)
    explicit = [c for c in actual if c.metadata["anchor_kind"] == "ANCHOR_1"]
    assert len(explicit) == 5
    assert all(abs(c.price - (expected_mean + c.metadata["sigma_multiple"] * expected_sigma)) < 1e-9
               for c in explicit)
