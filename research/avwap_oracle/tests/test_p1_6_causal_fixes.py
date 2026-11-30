"""Pieza P1-6 dedicated tests for causal avwap_oracle patches (A.1..A.4) and P0-3 IASS parity."""

from __future__ import annotations

import datetime as dt
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import polars as pl
import pytest

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from avwap_oracle.oracle.candidates import CandidateAnchor, attach_split_factors_and_causal_indicators
from avwap_oracle.oracle.permutation import (
    assign_spy_vol_quartiles,
    assign_spy_vol_quartiles_detailed,
    classify_opening_gap_bucket,
    fit_spy_vol_quartile_cutoffs,
    matched_monte_carlo_fdr,
)
from avwap_oracle.oracle.touches import evaluate_anchor_touches
from avwap_oracle.run_oracle import main as run_oracle_main
from avwap_oracle.run_oracle import run_oracle_study
from avwap_oracle.scoring.iass import IassConfig, IassFeatures, compute_iass
from avwap_oracle.universe import load_pilot_universe
from validation_harness.causal import causal_replay_and_truncation_test
from validation_harness.manifest import ExperimentManifest

REPO_ROOT = Path(__file__).resolve().parents[3]
P0_3_FIXTURE_PATH = REPO_ROOT / "fixtures" / "avwap_iass_confluence_reference.json"


def _trading_dates(start_date: str, count: int) -> list[str]:
    out: list[str] = []
    cur = dt.date.fromisoformat(start_date)
    while len(out) < count:
        if get_session_bounds(cur) is not None:
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


def _make_1d_bars(
    ticker: str,
    dates: list[str],
    closes: np.ndarray,
    *,
    highs: np.ndarray | None = None,
    lows: np.ndarray | None = None,
    opens: np.ndarray | None = None,
    volumes: np.ndarray | None = None,
) -> pl.DataFrame:
    rows: list[dict[str, Any]] = []
    for i, td in enumerate(dates):
        sb = get_session_bounds(td)
        assert sb is not None
        c = float(closes[i])
        o = float(opens[i]) if opens is not None else c
        h = float(highs[i]) if highs is not None else max(o, c) * 1.005
        low_px = float(lows[i]) if lows is not None else min(o, c) * 0.995
        w = float(volumes[i]) if volumes is not None else 1_000_000.0
        rows.append(
            {
                "ticker": ticker,
                "trade_date": td,
                "bucket_id": 0,
                "ts_open_utc_s": sb.rth_open_utc_s,
                "ts_close_utc_s": sb.rth_close_utc_s,
                "o": o,
                "h": h,
                "l": low_px,
                "c": c,
                "W": w,
                "mu": (h + low_px + c) / 3.0,
                "M2_within": 0.0,
                "bar_count": 390,
            }
        )
    return pl.DataFrame(rows)


# ---------------------------------------------------------------------------
# A.1 — Causal SPY IV30 Quartiles (No Back-Fill, Staleness SLA, Truncation)
# ---------------------------------------------------------------------------


def test_a1_spy_iv30_no_backfill_staleness_sla_and_truncation_invariance() -> None:
    dates = _trading_dates("2022-01-03", 120)
    rng = np.random.default_rng(np.random.PCG64(77))
    ivs = rng.uniform(0.12, 0.35, size=len(dates))

    # Build SPY cores starting ONLY at index 5 (dates 0..4 have NO prior valid IV -> MUST NOT back-fill!)
    # Also drop indices 81..88 so:
    #   - index 85 is 5 sessions after index 80 -> valid FORWARD_FILLED
    #   - index 86 is 6 sessions after index 80 -> exceeds SLA -> STALE (None)
    rows: list[dict[str, Any]] = []
    for i, td in enumerate(dates):
        if i < 5 or (81 <= i <= 88):
            continue
        rows.append({"ticker": "SPY", "trade_date": td, "iv_30d_dec": float(ivs[i])})
    spy_df = pl.DataFrame(rows)

    # 1) Default expanding causal mode: EXPANDING_CAUSAL_MATCH, warmup=60, staleness=5
    det = assign_spy_vol_quartiles_detailed(
        dates,
        spy_df,
        max_iv_staleness_sessions=5,
        min_warmup_sessions=60,
    )
    assert det.mode == "EXPANDING_CAUSAL_MATCH"
    # Zero back-fill on dates 0..4
    for d in dates[:5]:
        assert det.quartiles[d] is None
        assert det.statuses[d] == "UNDETERMINED"

    # Warmup incomplete during first 60 valid prior observations (indices 5..64 have < 60 strictly prior obs)
    for d in dates[5:65]:
        assert det.quartiles[d] is None
        assert det.statuses[d] == "UNDETERMINED"

    # At index 65, 60 strictly prior valid observations exist (indices 5..64) -> OBSERVED valid quartile
    assert det.quartiles[dates[65]] in (1, 2, 3, 4)
    assert det.statuses[dates[65]] == "OBSERVED"

    # Forward-fill SLA boundary around gap [81..88] after last valid index 80:
    # 81..85 are 1..5 sessions elapsed -> allowed FORWARD_FILLED
    for idx in range(81, 86):
        assert det.quartiles[dates[idx]] in (1, 2, 3, 4)
        assert det.statuses[dates[idx]] == "FORWARD_FILLED"
    # 86, 87, 88 are 6, 7, 8 sessions elapsed -> STALE (None)
    for idx in range(86, 89):
        assert det.quartiles[dates[idx]] is None
        assert det.statuses[dates[idx]] == "STALE"
    # Recovers at index 89
    assert det.quartiles[dates[89]] in (1, 2, 3, 4)
    assert det.statuses[dates[89]] == "OBSERVED"

    # 2) Strict future truncation & future perturbation invariance (diff == 0.0)
    def _compute_expanding_vec(sub_dates: list[str]) -> np.ndarray:
        sub_df = spy_df.filter(pl.col("trade_date") <= sub_dates[-1])
        qs, _ = assign_spy_vol_quartiles(
            sub_dates, sub_df, max_iv_staleness_sessions=5, min_warmup_sessions=60
        )
        return np.asarray([float(qs[d]) if qs[d] is not None else math.nan for d in sub_dates], dtype=np.float64)

    trunc_res = causal_replay_and_truncation_test(_compute_expanding_vec, dates, [70, 85, 100], tol=0.0)
    assert trunc_res.passed is True
    assert trunc_res.nan_mask_identical is True
    assert trunc_res.max_abs_diff == 0.0

    # Adversarial extreme IV jump after index 90 must produce ZERO change for all dates <= 90
    adv_df = spy_df.with_columns(
        pl.when(pl.col("trade_date") > dates[90]).then(9.99).otherwise(pl.col("iv_30d_dec")).alias("iv_30d_dec")
    )
    qs_base, _ = assign_spy_vol_quartiles(dates, spy_df, max_iv_staleness_sessions=5, min_warmup_sessions=60)
    qs_adv, _ = assign_spy_vol_quartiles(dates, adv_df, max_iv_staleness_sessions=5, min_warmup_sessions=60)
    for d in dates[:91]:
        assert qs_base[d] == qs_adv[d]

    # 3) Walk-forward train-fold causal match vs explicit retrospective exploratory tag
    train_cutoffs = fit_spy_vol_quartile_cutoffs(spy_df, train_end_date=dates[75])
    assert train_cutoffs is not None
    qs_wf, mode_wf = assign_spy_vol_quartiles(dates, spy_df, train_cutoffs=train_cutoffs)
    assert mode_wf == "TRAIN_FOLD_CAUSAL_MATCH"
    assert qs_wf[dates[0]] is None  # Still zero back-fill even with train_cutoffs!

    _, mode_retro = assign_spy_vol_quartiles(dates, spy_df, allow_retrospective_exploratory=True)
    assert mode_retro == "FULL_SAMPLE_RETROSPECTIVE_MATCH"


# ---------------------------------------------------------------------------
# A.2 — Causal Opening Gap Matching & Excessive Unmatched Rate Guard
# ---------------------------------------------------------------------------


def test_a2_opening_gap_matching_tolerance_bucket_and_inconclusive_guard() -> None:
    assert classify_opening_gap_bucket(0.20) == "LOW"
    assert classify_opening_gap_bucket(0.50) == "MID"
    assert classify_opening_gap_bucket(1.49) == "MID"
    assert classify_opening_gap_bucket(1.50) == "HIGH"
    assert classify_opening_gap_bucket(math.nan) is None

    dates = _trading_dates("2022-01-03", 220)
    n = len(dates)
    rng = np.random.default_rng(np.random.PCG64(314))
    shocks = rng.normal(0.0, 0.003, size=n)
    closes = 100.0 * np.exp(np.cumsum(shocks))
    opens = np.roll(closes, 1)
    opens[0] = closes[0]
    highs = np.maximum(opens, closes) * 1.003
    lows = np.minimum(opens, closes) * 0.997
    vols = np.full(n, 1_000_000.0)

    # Plant 4 anchors in 2022 with mature touches:
    # - 2 anchors have normal ~0.0 ATR gap (plenty of matching controls)
    # - 2 anchors have extreme 6.0 ATR opening gap (ZERO non-catalyst controls have gap within ±0.50 ATR!)
    anchor_idxs = [30, 75, 120, 165]
    extreme_gap_idxs = {120, 165}
    for a_i in anchor_idxs:
        ref_p = closes[a_i - 1]
        if a_i in extreme_gap_idxs:
            # 6.0 ATR opening gap (~+3.6% when daily ATR ~ 0.6)
            o_gap = ref_p * 1.05
            opens[a_i] = o_gap
            closes[a_i] = o_gap
            highs[a_i] = o_gap * 1.002
            lows[a_i] = o_gap * 0.998
            anchor_base = o_gap
        else:
            opens[a_i] = ref_p
            closes[a_i] = ref_p
            highs[a_i] = ref_p * 1.002
            lows[a_i] = ref_p * 0.998
            anchor_base = ref_p
        vols[a_i] = 15_000_000.0
        for u in range(a_i + 1, a_i + 10):
            lvl = anchor_base * (1.0 + 0.005 * min(u - a_i, 4))
            opens[u], highs[u], lows[u], closes[u] = lvl, lvl * 1.002, lvl * 0.998, lvl
        k_t = a_i + 10
        opens[k_t], highs[k_t], lows[k_t], closes[k_t] = (
            anchor_base * 1.014,
            anchor_base * 1.015,
            anchor_base * 1.006,
            anchor_base * 1.012,
        )
        for step_m in range(1, 6):
            f_i = k_t + step_m
            op_f = anchor_base * (1.012 + 0.004 * (step_m - 1))
            cl_f = anchor_base * (1.012 + 0.005 * step_m)
            opens[f_i], highs[f_i], lows[f_i], closes[f_i] = op_f, cl_f * 1.002, op_f * 0.999, cl_f
        # Re-anchor following bars to avoid spurious jumps
        for rem in range(k_t + 6, min(n, a_i + 40)):
            prev_c = closes[rem - 1]
            c_val = prev_c * math.exp(float(rng.normal(0.0, 0.002)))
            opens[rem], highs[rem], lows[rem], closes[rem] = prev_c, max(prev_c, c_val) * 1.002, min(prev_c, c_val) * 0.998, c_val

    bars = attach_split_factors_and_causal_indicators(
        _make_1d_bars("SPY", dates, closes, highs=highs, lows=lows, opens=opens, volumes=vols)
    )
    ts_opens = bars["ts_open_utc_s"].to_list()

    cands = [
        CandidateAnchor(
            anchor_id=f"SPY:GAP_TEST:{a_i}",
            ticker="SPY",
            family="BREAKAWAY_GAP",
            polarity="LONG",
            anchor_ts=int(ts_opens[a_i]),
            activated_ts=int(ts_opens[a_i]),
            available_at_utc_s=int(ts_opens[a_i]),
            anchor_idx=a_i,
            activated_idx=a_i,
            confirmation_lag=0,
            event_source="gap_test",
            feature_asof=int(ts_opens[a_i]),
            data_coverage=1.0,
            iass=compute_iass(IassFeatures(family="BREAKAWAY_GAP", feature_asof=int(ts_opens[a_i]))),
            is_negative_control=False,
        )
        for a_i in anchor_idxs
    ]
    ts_map = {c.anchor_id: evaluate_anchor_touches(c, bars) for c in cands}

    # Tolerance mode: the 2 extreme-gap anchors fail matching (2/4 = 0.50 > 0.15) -> INCONCLUSIVE!
    perm_tol = matched_monte_carlo_fdr(
        {"SPY": cands},
        {"SPY": ts_map},
        {"SPY": bars},
        {"SPY": ()},
        gap_match_mode="TOLERANCE",
        gap_atr_tol=0.50,
        max_unmatched_rate=0.15,
        n_perm=80,
        seed=42,
        min_pool_size=2,
    )
    fam_tol = perm_tol.results_by_family["BREAKAWAY_GAP"]
    assert fam_tol.anchors_with_mature_touches == 4
    assert fam_tol.anchors_insufficient_matches == 2
    assert fam_tol.unmatched_rate is not None and math.isclose(fam_tol.unmatched_rate, 0.50, abs_tol=1e-12)
    assert fam_tol.verdict == "INCONCLUSIVE"
    assert fam_tol.verdict_reason == "EXCESSIVE_UNMATCHED_PLACEBO_RATE"
    assert fam_tol.gap_discrepancy_mean_atr is not None and fam_tol.gap_discrepancy_mean_atr <= 0.50 + 1e-12

    # Bucket mode also marks INCONCLUSIVE when HIGH-gap anchors lack HIGH-gap controls
    perm_bkt = matched_monte_carlo_fdr(
        {"SPY": cands},
        {"SPY": ts_map},
        {"SPY": bars},
        {"SPY": ()},
        gap_match_mode="BUCKET",
        max_unmatched_rate=0.15,
        n_perm=80,
        seed=42,
        min_pool_size=2,
    )
    fam_bkt = perm_bkt.results_by_family["BREAKAWAY_GAP"]
    assert fam_bkt.verdict == "INCONCLUSIVE"
    assert fam_bkt.verdict_reason == "EXCESSIVE_UNMATCHED_PLACEBO_RATE"

    # Normal-gap-only subset passes cleanly with unmatched_rate == 0.0 and verdict == 'EVALUATED'
    cands_normal = [c for c in cands if c.anchor_idx not in extreme_gap_idxs]
    perm_ok = matched_monte_carlo_fdr(
        {"SPY": cands_normal},
        {"SPY": ts_map},
        {"SPY": bars},
        {"SPY": ()},
        gap_match_mode="TOLERANCE",
        gap_atr_tol=0.50,
        max_unmatched_rate=0.15,
        n_perm=80,
        seed=42,
        min_pool_size=2,
    )
    fam_ok = perm_ok.results_by_family["BREAKAWAY_GAP"]
    assert fam_ok.unmatched_rate == 0.0
    assert fam_ok.verdict == "EVALUATED"
    assert fam_ok.gap_discrepancy_mean_atr is not None and fam_ok.gap_discrepancy_mean_atr <= 0.50 + 1e-12


# ---------------------------------------------------------------------------
# A.3 — Exact <= 1e-9 Parity of scoring/iass.py vs P0-3 Reference Fixture
# ---------------------------------------------------------------------------


def _camel_fixture_to_iass_features(raw: dict[str, Any]) -> IassFeatures:
    mapping = {
        "family": "family",
        "polarity": "polarity",
        "featureAsof": "feature_asof",
        "marketProfile": "market_profile",
        "derivativesSupported": "derivatives_supported",
        "pillarApplicability": "pillar_applicability",
        "pillarFreshness": "pillar_freshness",
        "oratsOpraCovered": "orats_opra_covered",
        "oiSource": "oi_source",
        "rvolZ": "rvol_z",
        "floatTurnoverPct": "float_turnover_pct",
        "floatIsPit": "float_is_pit",
        "floatAsofUtcS": "float_asof_utc_s",
        "allowNonPitFloatSensitivity": "allow_non_pit_float_sensitivity",
        "auctionRatioZ": "auction_ratio_z",
        "realizedReturn": "realized_return",
        "realizedReturnStartTsUtcS": "realized_return_start_ts_utc_s",
        "impliedMoveDec": "implied_move_dec",
        "impliedMoveAvailableAtUtcS": "implied_move_available_at_utc_s",
        "oiGexShock": "oi_gex_shock",
        "ivChangeZ": "iv_change_z",
        "termTransitionScore": "term_transition_score",
        "catalystDataAvailable": "catalyst_data_available",
        "actualValue": "actual_value",
        "estimatedValue": "estimated_value",
        "surpriseIsPitVerified": "surprise_is_pit_verified",
        "surpriseAvailableAtUtcS": "surprise_available_at_utc_s",
        "gapAtr": "gap_atr",
        "closeDispAtr": "close_disp_atr",
        "atrValid": "atr_valid",
        "atrAvailableAtUtcS": "atr_available_at_utc_s",
    }
    kwargs: dict[str, Any] = {}
    for k, v in raw.items():
        if k not in mapping:
            raise KeyError(f"Unmapped P0-3 fixture field: {k!r}")
        kwargs[mapping[k]] = v
    return IassFeatures(**kwargs)


def _collect_all_iass_fixture_cases(fixture: dict[str, Any]) -> list[tuple[str, dict[str, Any], dict[str, Any]]]:
    cases: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
    # 6.2
    for key in ("asset_a", "asset_b"):
        item = fixture["gv_6_2_fixed_prior_paradox"][key]
        cases.append((f"gv_6_2:{key}", item["features"], item["expected"]))
    # 6.3
    for idx, row in enumerate(fixture["gv_6_3_coverage_sensitivity"]["rows"]):
        cases.append((f"gv_6_3:row_{idx}_S{row['theoretical_s_param']}_c{row['target_coverage']}", row["features"], row["expected"]))
    # 6.4
    for key, item in fixture["gv_6_4_intra_pillar_coverage"].items():
        cases.append((f"gv_6_4:{key}", item["features"], item["expected"]))
    # 6.5
    for key, item in fixture["gv_6_5_byma_lite_vs_d_missing"].items():
        cases.append((f"gv_6_5:{key}", item["features"], item["expected"]))
    # 6.6
    for step in fixture["gv_6_6_ex_dividend_regular_negative_control"]["progression"]:
        cases.append((f"gv_6_6:{step['step_id']}", step["features"], step["expected"]))
    # 6.10
    for key in (
        "iass_case_a_all_applicable_missing",
        "iass_case_b_none_applicable",
        "iass_genuine_zero_observations",
        "iass_stale_pillar_d",
        "iass_not_supported_ignores_residual_cache",
    ):
        item = fixture["gv_6_10_invalid_and_edge_cases"][key]
        cases.append((f"gv_6_10:{key}", item["features"], item["expected"]))
    return cases


def test_a3_iass_python_mirror_parity_le_1e_9_against_p0_3_fixture() -> None:
    assert P0_3_FIXTURE_PATH.is_file()
    fixture = json.loads(P0_3_FIXTURE_PATH.read_text(encoding="utf-8"))
    cases = _collect_all_iass_fixture_cases(fixture)
    assert len(cases) == 54

    cfg = IassConfig()
    assert cfg.prior is None
    assert not hasattr(cfg, "degradation_prior")

    max_err = 0.0
    tol = 1e-9

    def _check_opt_num(label: str, actual: float | None, expected: float | None) -> None:
        nonlocal max_err
        if expected is None:
            assert actual is None, f"{label}: expected None, got {actual!r}"
        else:
            assert actual is not None and math.isfinite(actual), f"{label}: expected {expected}, got {actual!r}"
            err = abs(actual - float(expected))
            max_err = max(max_err, err)
            assert err <= tol, f"{label}: |{actual} - {expected}| = {err} > {tol}"

    for case_id, feat_raw, exp in cases:
        feats = _camel_fixture_to_iass_features(feat_raw)
        bd = compute_iass(feats, cfg)
        dto = bd.to_dto()
        # Strict JSON serialization without NaN/Infinity
        json.dumps(dto, allow_nan=False)

        assert bd.prior is None
        assert dto["prior"] is None
        assert dto["tier"] == exp["tier"], f"{case_id}: tier mismatch"
        assert dto["status"] == exp["status"], f"{case_id}: status mismatch"
        assert dto["pillar_availability"] == exp["pillar_availability"], f"{case_id}: availability mismatch"
        assert dto["degradation_reasons"] == exp["degradation_reasons"], f"{case_id}: reasons mismatch"
        assert dto["applicable_coverage_state"] == exp["applicable_coverage_state"]
        assert dto["system_coverage_state"] == exp["system_coverage_state"]
        assert dto["score_available_state"] == exp["score_available_state"]

        # Verify internal NaN when state == 'NAN'
        if exp["score_available_state"] == "NAN":
            assert math.isnan(bd.score_available)
            assert bd.score_renormalized is None
        if exp["applicable_coverage_state"] == "NAN":
            assert math.isnan(bd.applicable_coverage)

        for field in (
            "w_system",
            "w_applicable",
            "w_observed",
            "q_observed",
            "applicable_coverage",
            "system_coverage",
            "data_coverage",
            "score_available",
            "score_renormalized",
            "score_conservative",
            "manski_width",
        ):
            _check_opt_num(f"{case_id}.{field}", dto[field], exp[field])

        _check_opt_num(
            f"{case_id}.manski[0]", dto["manski_worst_case_bounds"][0], exp["manski_worst_case_bounds"][0]
        )
        _check_opt_num(
            f"{case_id}.manski[1]", dto["manski_worst_case_bounds"][1], exp["manski_worst_case_bounds"][1]
        )

        for map_key in ("pillar_scores", "component_scores", "component_coverage", "effective_weights", "weighted_contributions"):
            for k, ev in exp[map_key].items():
                _check_opt_num(f"{case_id}.{map_key}.{k}", dto[map_key][k], ev)

    assert max_err <= 1e-9

    # Verify optional min_applicable_coverage gate on IassConfig
    cfg_min_cov = IassConfig(min_applicable_coverage=0.80)
    feats_70 = _camel_fixture_to_iass_features(fixture["gv_6_5_byma_lite_vs_d_missing"]["derivatives_applicable_missing"]["features"])
    bd_blocked = compute_iass(feats_70, cfg_min_cov)
    assert bd_blocked.applicable_coverage < 0.80
    assert bd_blocked.tier == "INSUFFICIENT_DATA"


# ---------------------------------------------------------------------------
# A.4 — Immutable Pre-Registration Manifest Gate & Survivorship Metadata
# ---------------------------------------------------------------------------


def test_a4_run_oracle_confirmatory_manifest_gate_and_universe_metadata(tmp_path: Path) -> None:
    dates = _trading_dates("2022-01-03", 90)
    rng = np.random.default_rng(np.random.PCG64(7))
    d_root = tmp_path / "data"
    (d_root / "canonical" / "rth_1D").mkdir(parents=True, exist_ok=True)
    for sym, drift in (("SPY", 0.001), ("TWTR", -0.001)):
        rets = drift + 0.01 * rng.standard_normal(len(dates))
        closes = 100.0 * np.cumprod(1.0 + rets)
        closes[30] *= 1.08
        _make_1d_bars(sym, dates, closes).write_parquet(d_root / "canonical" / "rth_1D" / f"{sym}.parquet")

    # 1) Confirmatory mode WITHOUT --manifest MUST be blocked (both programmatic & CLI)
    with pytest.raises(ValueError, match="CONFIRMATORY_REQUIRES_MANIFEST"):
        run_oracle_study(
            tickers=["SPY", "TWTR"],
            n_perm=20,
            seed=42,
            data_dir=d_root,
            config_path=tmp_path / "cfg_err.json",
            json_report_path=tmp_path / "res_err.json",
            md_report_path=tmp_path / "rep_err.md",
            confirmatory=True,
        )

    with pytest.raises(ValueError, match="CONFIRMATORY_REQUIRES_MANIFEST"):
        run_oracle_main(["--tickers", "SPY,TWTR", "--n-perm", "20", "--confirmatory", "--data-dir", str(d_root)])

    # 2) Confirmatory mode with EXPLORATORY manifest MUST be rejected
    exp_manifest = ExperimentManifest(
        experiment_id="exp_bad_phase",
        version="1.0.0",
        created_at_utc="2026-11-29T12:00:00Z",
        author="tester",
        hypothesis="Exploratory trial cannot run confirmatorily.",
        phase="EXPLORATORY",
        universe_id="US_FULL_56",
        universe_selection_mode="RETROSPECTIVE_QUOTA",
        feature_ids=("f3_avwap_anchor_distance",),
        target_definition="MEAN_ANCHOR_AER_H5",
        horizon_bars=5,
        train_window=("2021-01-15", "2024-12-31"),
        validation_window=("2025-01-02", "2025-12-31"),
        sealed_holdout=("2026-01-02", "2026-11-24"),
        split_scheme="NESTED_WALKFORWARD",
        primary_metric="MEAN_ANCHOR_AER_H5",
        secondary_metrics=("WIN_RATE_2_1_H5",),
        multiple_testing_control="ROMANO_WOLF_STEPDOWN",
        decision_thresholds={"alpha": 0.05},
        random_seed=42,
    )
    exp_m_path = tmp_path / "exp_manifest.json"
    exp_manifest.save_json(exp_m_path)
    with pytest.raises(ValueError, match="CONFIRMATORY_REJECTS_EXPLORATORY_MANIFEST"):
        run_oracle_study(
            tickers=["SPY", "TWTR"],
            n_perm=20,
            seed=42,
            data_dir=d_root,
            config_path=tmp_path / "cfg_e.json",
            json_report_path=tmp_path / "res_e.json",
            md_report_path=tmp_path / "rep_e.md",
            manifest_path=exp_m_path,
            confirmatory=True,
        )

    # 3) Run without manifest -> tagged EXPLORATORY & blocks IMPLEMENT_CANDIDATE
    out_exp = run_oracle_study(
        tickers=["SPY", "TWTR"],
        n_perm=20,
        seed=42,
        data_dir=d_root,
        config_path=tmp_path / "cfg_no_m.json",
        json_report_path=tmp_path / "res_no_m.json",
        md_report_path=tmp_path / "rep_no_m.md",
    )
    assert out_exp["phase"] == "EXPLORATORY"
    assert out_exp["implement_candidate_allowed"] is False
    assert out_exp["manifest_sha256"] is None
    assert out_exp["universe_metadata"]["selection_mode"] == "RETROSPECTIVE_QUOTA"
    assert out_exp["universe_metadata"]["delisted_count"] == 1
    assert "survivorship_delta_atr" in out_exp["universe_metadata"]

    # 4) Retrospective flag degrades run to EXPLORATORY_ONLY & is forbidden in confirmatory mode
    conf_manifest = ExperimentManifest(
        experiment_id="exp_confirmatory_valid",
        version="1.0.0",
        created_at_utc="2026-11-29T12:00:00Z",
        author="tester",
        hypothesis="Confirmatory pre-registered run.",
        phase="CONFIRMATORY",
        universe_id="US_FULL_56",
        universe_selection_mode="RETROSPECTIVE_QUOTA",
        feature_ids=("f3_avwap_anchor_distance",),
        target_definition="MEAN_ANCHOR_AER_H5",
        horizon_bars=5,
        train_window=("2021-01-15", "2024-12-31"),
        validation_window=("2025-01-02", "2025-12-31"),
        sealed_holdout=("2026-01-02", "2026-11-24"),
        split_scheme="NESTED_WALKFORWARD",
        primary_metric="MEAN_ANCHOR_AER_H5",
        secondary_metrics=("WIN_RATE_2_1_H5",),
        multiple_testing_control="ROMANO_WOLF_STEPDOWN",
        decision_thresholds={"alpha": 0.05},
        random_seed=42,
    )
    conf_m_path = tmp_path / "conf_manifest.json"
    expected_sha = conf_manifest.save_json(conf_m_path)

    with pytest.raises(ValueError, match="FULL_SAMPLE_RETROSPECTIVE_MATCH"):
        run_oracle_study(
            tickers=["SPY", "TWTR"],
            n_perm=20,
            seed=42,
            data_dir=d_root,
            config_path=tmp_path / "cfg_r.json",
            json_report_path=tmp_path / "res_r.json",
            md_report_path=tmp_path / "rep_r.md",
            manifest_path=conf_m_path,
            confirmatory=True,
            allow_retrospective_exploratory=True,
        )

    out_conf = run_oracle_study(
        tickers=["SPY", "TWTR"],
        n_perm=20,
        seed=42,
        data_dir=d_root,
        config_path=tmp_path / "cfg_c.json",
        json_report_path=tmp_path / "res_c.json",
        md_report_path=tmp_path / "rep_c.md",
        manifest_path=conf_m_path,
        confirmatory=True,
    )
    assert out_conf["phase"] == "CONFIRMATORY"
    assert out_conf["implement_candidate_allowed"] is True
    assert out_conf["manifest_sha256"] == expected_sha
    assert out_conf["manifest_experiment_id"] == "exp_confirmatory_valid"

    # Pilot universe metadata check
    uni = load_pilot_universe()
    assert uni.selection_mode == "RETROSPECTIVE_QUOTA"
    assert uni.effective_delisted_count == 11
    meta = uni.universe_metadata()
    assert meta["selection_mode"] == "RETROSPECTIVE_QUOTA"
    assert meta["delisted_count"] == 11
