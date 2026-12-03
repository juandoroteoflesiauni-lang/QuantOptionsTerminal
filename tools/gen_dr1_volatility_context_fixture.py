#!/usr/bin/env python3
"""
Pieza F3-7 — Independent Python 3 stdlib oracle for DR-1 Level 1 Volatility Context Bridge:
  - Daily OHLC variance estimators (Garman-Klass + overnight jump variance, close-to-close^2).
  - Expanding causal Log-HAR-RV (Corsi 2009) for H=21 and H=5 (strictly OHLC-only, zero IV30),
    solved explicitly via 4x4 Ridge normal equations (unpenalized intercept) with Gaussian
    elimination and partial pivoting, plus log-normal Jensen bias correction and 20-day RW baseline.
  - Causal empirical volatility cones over horizons H in {2, 5, 10, 15, 21, 60} with Type-7
    quantiles, percentile ranks, regime classification, and calibration horizon notes.
  - Time-scaled inter-trade volatility proxy for BYMA_LITE (max 60 official sessions) and
    explicit ABSTAIN blocking for illiquid BYMA_LITE tickers.
  - OPA / M&A IV Collapse Guard (4% absolute floor, IV/RV < 0.25 with RV >= 10%, ORATS IV30
    staleness > 5 sessions) without blocking historical volatility cones.
  - Dual VRP alignment (IV30 vs RV_only 21d) with RICH_IV / FAIR_IV / CHEAP_IV regime bands
    and immutable CONTEXT_ONLY_LEVEL_1 governance seal.

Strict constraints:
  - Python standard library only (argparse, hashlib, json, math, pathlib, typing).
  - Zero network access, zero system clock dependency, zero TypeScript invocation.
  - Deterministic UTF-8 LF JSON serialization (allow_nan=False, indent=2, sort_keys=True).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
from typing import Any

TRADING_DAYS_PER_YEAR = 252
MAX_UTC_SEC_EXCLUSIVE = 100_000_000_000
BASE_EPOCH_SEC = 1_704_153_600  # Fixed deterministic 2024-01-02T00:00:00Z
DAY_SECONDS = 86_400

CONE_HORIZONS = (2, 5, 10, 15, 21, 60)
CORE_CONE_HORIZONS = (2, 5, 21)

DR1_IV_ABSOLUTE_FLOOR_ANN = 0.04
DR1_IV_TO_RV_COLLAPSE_RATIO = 0.25
DR1_IV_RATIO_GUARD_MIN_RV_ANN = 0.10
DR1_MAX_ORATS_IV_STALENESS_SESSIONS = 5
DR1_VRP_RICH_RATIO_THRESHOLD = 1.15
DR1_VRP_CHEAP_RATIO_THRESHOLD = 0.85
DR1_RV_REFERENCE_HORIZON_BARS = 21
DR1_RV_SWING_HORIZON_BARS = 5
DR1_RV_BASELINE_RW_WINDOW = 20
DR1_BYMA_LITE_TIME_SCALED_MAX_SESSIONS = 60

DR1_LEVEL1_CONTEXT_GOVERNANCE: dict[str, Any] = {
    "level": "CONTEXT_ONLY_LEVEL_1",
    "regimeTag": "CONTEXT_ONLY",
    "executionAuthorized": False,
    "containsExperimentalSignals": False,
    "containsPredictiveHarIv": False,
}


def to_dto_nullable(val: float | None) -> float | None:
    if val is None or not math.isfinite(val):
        return None
    return 0.0 if val == 0.0 else float(val)


def dedupe_codes(codes: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for code in codes:
        if code not in seen:
            seen.add(code)
            out.append(code)
    return out


def is_valid_utc_sec(ts: Any) -> bool:
    return (
        isinstance(ts, int)
        and not isinstance(ts, bool)
        and 0 < ts < MAX_UTC_SEC_EXCLUSIVE
    )


def _clean_positive_float(val: Any) -> float:
    if val is None or isinstance(val, bool):
        return math.nan
    num = float(val)
    if not math.isfinite(num) or num <= 0.0:
        return math.nan
    return num


def _clean_non_negative_float(val: Any) -> float:
    if val is None or isinstance(val, bool):
        return math.nan
    num = float(val)
    if not math.isfinite(num) or num < 0.0:
        return math.nan
    return num


def is_valid_single_ohlc(bar: dict[str, Any]) -> bool:
    if bar.get("isMissingBar") is True:
        return False
    if not is_valid_utc_sec(bar.get("timestampUtcSec")):
        return False
    for field in ("open", "high", "low", "close", "volume"):
        raw = bar.get(field)
        if raw is None or isinstance(raw, bool) or not math.isfinite(float(raw)):
            return False
    o = float(bar["open"])
    h = float(bar["high"])
    l = float(bar["low"])
    c = float(bar["close"])
    v = float(bar["volume"])
    if o <= 0.0 or h <= 0.0 or l <= 0.0 or c <= 0.0 or v < 0.0:
        return False
    return h >= max(o, c) and l <= min(o, c) and h >= l


def check_prefix_timestamps(bars: list[dict[str, Any]], end_idx: int) -> tuple[bool, bool]:
    """Return (has_invalid_ts, has_non_monotonic_ts) over bars[0..end_idx]."""
    has_invalid = False
    has_non_mono = False
    last_ts = -math.inf
    for idx in range(0, end_idx + 1):
        ts = bars[idx].get("timestampUtcSec")
        if not is_valid_utc_sec(ts):
            has_invalid = True
        elif float(ts) <= last_ts:
            has_non_mono = True
        else:
            last_ts = float(ts)
    return has_invalid, has_non_mono


def oracle_daily_ohlc_variances(bars: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Textbook daily Garman-Klass + overnight variance and close-to-close squared return."""
    gk_coeff = 2.0 * math.log(2.0) - 1.0
    out: list[dict[str, Any]] = []
    max_valid_ts = -math.inf
    prev_valid = False
    prev_close = math.nan

    for idx, bar in enumerate(bars):
        raw_ts = bar.get("timestampUtcSec")
        ts_ok = is_valid_utc_sec(raw_ts)
        prev_raw_ts = None if idx == 0 else bars[idx - 1].get("timestampUtcSec")
        prev_ts_ok = True if idx == 0 else is_valid_utc_sec(prev_raw_ts)
        monotonic = (
            ts_ok
            and float(raw_ts) > max_valid_ts
            and (idx == 0 or (prev_ts_ok and int(raw_ts) > int(prev_raw_ts)))
        )
        if ts_ok and float(raw_ts) > max_valid_ts:
            max_valid_ts = float(raw_ts)

        bar_ok = monotonic and is_valid_single_ohlc(bar)
        if not bar_ok:
            out.append(
                {
                    "timestampUtcSec": int(raw_ts) if ts_ok else math.nan,
                    "ccSquaredReturn": math.nan,
                    "overnightSquaredReturn": math.nan,
                    "garmanKlassVar": math.nan,
                    "gkWithOvernightVar": math.nan,
                    "isValidOhlc": False,
                }
            )
            prev_valid = False
            prev_close = math.nan
            continue

        o = float(bar["open"])
        h = float(bar["high"])
        l = float(bar["low"])
        c = float(bar["close"])

        u_hl = math.log(h / l)
        u_co = math.log(c / o)
        gk_var = 0.5 * u_hl * u_hl - gk_coeff * u_co * u_co

        if idx > 0 and prev_valid and math.isfinite(prev_close) and prev_close > 0.0:
            r_cc = math.log(c / prev_close)
            r_on = math.log(o / prev_close)
            cc_sq = r_cc * r_cc
            on_sq = r_on * r_on
            gk_on = on_sq + gk_var
        else:
            cc_sq = math.nan
            on_sq = math.nan
            gk_on = math.nan

        out.append(
            {
                "timestampUtcSec": int(raw_ts),
                "ccSquaredReturn": cc_sq,
                "overnightSquaredReturn": on_sq,
                "garmanKlassVar": gk_var,
                "gkWithOvernightVar": gk_on,
                "isValidOhlc": True,
            }
        )
        prev_valid = True
        prev_close = c

    return out


def oracle_time_scaled_vol(
    bars: list[dict[str, Any]],
    start_idx: int,
    end_idx: int,
) -> tuple[int, float, float]:
    """Time-scaled inter-trade volatility (m_obs, sigma_daily, sigma_ann) over [start_idx..end_idx]."""
    if start_idx < 0 or end_idx >= len(bars) or end_idx < start_idx:
        return 0, math.nan, math.nan

    has_inv, has_non_mono = check_prefix_timestamps(bars, end_idx)
    if has_inv or has_non_mono:
        return 0, math.nan, math.nan

    official_sessions: list[tuple[bool, float, float]] = []
    for idx in range(start_idx, end_idx + 1):
        b = bars[idx]
        is_off = True if b.get("isOfficialTradingDay") is None else bool(b["isOfficialTradingDay"])
        if not is_off:
            continue
        if b.get("isMissingBar") is True:
            official_sessions.append((True, 0.0, math.nan))
            continue
        if not is_valid_single_ohlc(b):
            return 0, math.nan, math.nan
        nv_raw = b.get("notionalVolumeArs")
        if nv_raw is not None:
            if isinstance(nv_raw, bool) or not math.isfinite(float(nv_raw)) or float(nv_raw) < 0.0:
                return 0, math.nan, math.nan
            nv = float(nv_raw)
        else:
            vol = float(b["volume"])
            nv = 0.0 if vol == 0.0 else vol * float(b["close"])
        official_sessions.append((False, nv, float(b["close"])))

    traded: list[tuple[int, float]] = []
    for pos, (is_miss, nv, c_px) in enumerate(official_sessions):
        if is_miss or nv == 0.0:
            continue
        traded.append((pos, c_px))

    m = len(traded) - 1
    if m < 2:
        return max(0, m), math.nan, math.nan

    rets: list[float] = []
    dts: list[int] = []
    for k in range(1, len(traded)):
        dt_k = traded[k][0] - traded[k - 1][0]
        if dt_k < 1:
            return 0, math.nan, math.nan
        rets.append(math.log(traded[k][1] / traded[k - 1][1]))
        dts.append(dt_k)

    sum_dt = float(sum(dts))
    mu_hat = sum(rets) / sum_dt
    weighted_ss = sum(((r_k - mu_hat * dt_k) ** 2) / float(dt_k) for r_k, dt_k in zip(rets, dts))
    var_daily = weighted_ss / float(m - 1)
    if not math.isfinite(var_daily) or var_daily < 0.0:
        return 0, math.nan, math.nan
    sig_d = math.sqrt(var_daily)
    return m, sig_d, sig_d * math.sqrt(TRADING_DAYS_PER_YEAR)


def solve_gauss_partial_pivot_4x4(mat_a: list[list[float]], vec_b: list[float]) -> list[float] | None:
    """Explicit 4x4 linear system solver using Gaussian elimination with partial pivoting."""
    aug = [mat_a[r][:] + [vec_b[r]] for r in range(4)]
    for col in range(4):
        piv = max(range(col, 4), key=lambda r: abs(aug[r][col]))
        if not math.isfinite(aug[piv][col]) or abs(aug[piv][col]) <= 1e-15:
            return None
        if piv != col:
            aug[col], aug[piv] = aug[piv], aug[col]
        diag = aug[col][col]
        for r in range(col + 1, 4):
            factor = aug[r][col] / diag
            aug[r][col] = 0.0
            for c in range(col + 1, 5):
                aug[r][c] -= factor * aug[col][c]

    x = [0.0] * 4
    for r in range(3, -1, -1):
        rhs = aug[r][4] - sum(aug[r][c] * x[c] for c in range(r + 1, 4))
        diag = aug[r][r]
        if abs(diag) <= 1e-15:
            return None
        x[r] = rhs / diag
    return x


def oracle_expanding_log_har_rv_at_index(
    bars: list[dict[str, Any]],
    *,
    universe: str,
    horizon_bars: int,
    as_of_idx: int,
    byma_gate: str | None = None,
    min_fit_obs: int = 60,
    ridge_lambda: float = 1e-4,
    eps: float = 1e-10,
    rw_window: int = DR1_RV_BASELINE_RW_WINDOW,
    byma_max_sessions: int = DR1_BYMA_LITE_TIME_SCALED_MAX_SESSIONS,
) -> dict[str, Any]:
    """Strictly causal expanding-window Log-HAR-RV forecast (OHLC-only, zero IV30)."""
    if not bars or as_of_idx < 0 or as_of_idx >= len(bars):
        return {
            "status": "ABSTAIN",
            "forecastVolAnn": math.nan,
            "rwBaselineVolAnn": math.nan,
            "fitSampleSize": 0,
            "reasonCodes": ["INSUFFICIENT_FIT_OBSERVATIONS"],
        }

    has_inv, has_non_mono = check_prefix_timestamps(bars, as_of_idx)
    if has_inv or has_non_mono:
        return {
            "status": "ABSTAIN",
            "forecastVolAnn": math.nan,
            "rwBaselineVolAnn": math.nan,
            "fitSampleSize": 0,
            "reasonCodes": ["INVALID_TIMESTAMP_UTC_SEC" if has_inv else "NON_MONOTONIC_TIMESTAMPS"],
        }

    if byma_gate == "ABSTAIN":
        return {
            "status": "ABSTAIN",
            "forecastVolAnn": math.nan,
            "rwBaselineVolAnn": math.nan,
            "fitSampleSize": 0,
            "reasonCodes": ["ILLIQUID_BYMA_LITE_BLOCKED"],
        }

    t = as_of_idx
    win_start_byma = max(0, t - (byma_max_sessions - 1))
    has_zero_vol = any(
        (True if bars[i].get("isOfficialTradingDay") is None else bool(bars[i]["isOfficialTradingDay"]))
        and (
            bars[i].get("isMissingBar") is True
            or float(bars[i]["volume"]) == 0.0
            or bars[i].get("notionalVolumeArs") == 0
        )
        for i in range(win_start_byma, t + 1)
    )

    if universe == "BYMA_LITE" and (byma_gate == "DEGRADED" or has_zero_vol):
        obs_cnt, sig_d, sig_ann = oracle_time_scaled_vol(bars, win_start_byma, t)
        if not math.isfinite(sig_d) or not math.isfinite(sig_ann):
            return {
                "status": "ABSTAIN",
                "forecastVolAnn": math.nan,
                "rwBaselineVolAnn": math.nan,
                "fitSampleSize": obs_cnt,
                "reasonCodes": [
                    "BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK",
                    "INSUFFICIENT_TIME_SCALED_OBSERVATIONS",
                ],
            }
        return {
            "status": "DEGRADED",
            "forecastVolAnn": sig_ann,
            "rwBaselineVolAnn": sig_ann,
            "fitSampleSize": obs_cnt,
            "reasonCodes": ["BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK"],
        }

    prefix = bars[: t + 1]
    daily = oracle_daily_ohlc_variances(prefix)
    n = len(prefix)

    # Causal log-variance regressors from Garman-Klass + overnight jump variance
    xd = [math.nan] * n
    xw = [math.nan] * n
    xm = [math.nan] * n
    for s in range(n):
        v0 = daily[s]["gkWithOvernightVar"]
        if math.isfinite(v0) and v0 >= 0.0:
            xd[s] = math.log(v0 + eps)
        if s >= 4:
            vs_w = [daily[k]["gkWithOvernightVar"] for k in range(s - 4, s + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in vs_w):
                xw[s] = math.log(sum(vs_w) / 5.0 + eps)
        if s >= 21:
            vs_m = [daily[k]["gkWithOvernightVar"] for k in range(s - 21, s + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in vs_m):
                xm[s] = math.log(sum(vs_m) / 22.0 + eps)

    # Causal 20-day Random-Walk baseline at index t
    rw_ann = math.nan
    if t >= rw_window - 1:
        cc_sl = [daily[k]["ccSquaredReturn"] for k in range(t - rw_window + 1, t + 1)]
        if all(math.isfinite(v) and v >= 0.0 for v in cc_sl):
            rw_ann = math.sqrt(TRADING_DAYS_PER_YEAR * (sum(cc_sl) / float(rw_window)))

    # Strictly causal expanding training pairs: s <= t - H
    pairs: list[tuple[float, float, float, float]] = []
    for s in range(0, t - horizon_bars + 1):
        if not (math.isfinite(xd[s]) and math.isfinite(xw[s]) and math.isfinite(xm[s])):
            continue
        fut_cc = [daily[u]["ccSquaredReturn"] for u in range(s + 1, s + horizon_bars + 1)]
        if all(math.isfinite(v) and v >= 0.0 for v in fut_cc):
            y_s = math.log(sum(fut_cc) / float(horizon_bars) + eps)
            pairs.append((xd[s], xw[s], xm[s], y_s))

    curr_ok = math.isfinite(xd[t]) and math.isfinite(xw[t]) and math.isfinite(xm[t])
    if len(pairs) < min_fit_obs or not curr_ok:
        reasons: list[str] = []
        if len(pairs) < min_fit_obs:
            reasons.append("INSUFFICIENT_FIT_OBSERVATIONS")
        if not curr_ok:
            reasons.append("INVALID_CURRENT_REGRESSORS")
        return {
            "status": "ABSTAIN",
            "forecastVolAnn": math.nan,
            "rwBaselineVolAnn": rw_ann,
            "fitSampleSize": len(pairs),
            "reasonCodes": reasons,
        }

    # Normal equations: (X^T X + lambda * diag(0, 1, 1, 1)) beta = X^T y
    xtx = [[0.0] * 4 for _ in range(4)]
    xty = [0.0] * 4
    for p_xd, p_xw, p_xm, p_y in pairs:
        row = (1.0, p_xd, p_xw, p_xm)
        for j in range(4):
            xty[j] += row[j] * p_y
            for k in range(4):
                xtx[j][k] += row[j] * row[k]
    xtx[1][1] += ridge_lambda
    xtx[2][2] += ridge_lambda
    xtx[3][3] += ridge_lambda

    betas = solve_gauss_partial_pivot_4x4(xtx, xty)
    if betas is None:
        return {
            "status": "ABSTAIN",
            "forecastVolAnn": math.nan,
            "rwBaselineVolAnn": rw_ann,
            "fitSampleSize": len(pairs),
            "reasonCodes": ["SINGULAR_HAR_DESIGN_MATRIX"],
        }

    b0, bd, bw, bm = betas
    rss = sum(
        (p_y - (b0 + bd * p_xd + bw * p_xw + bm * p_xm)) ** 2
        for p_xd, p_xw, p_xm, p_y in pairs
    )
    sigma2_res = rss / float(len(pairs) - 4)
    y_hat_t = b0 + bd * xd[t] + bw * xw[t] + bm * xm[t]
    # Log-normal Jensen bias correction
    f_var = max(eps, math.exp(y_hat_t + 0.5 * sigma2_res) - eps)
    f_vol = math.sqrt(TRADING_DAYS_PER_YEAR * f_var)

    return {
        "status": "VALID",
        "forecastVolAnn": f_vol,
        "rwBaselineVolAnn": rw_ann,
        "fitSampleSize": len(pairs),
        "reasonCodes": ["OK"],
    }


def type7_quantile(sorted_vals: list[float], p: float) -> float:
    n = len(sorted_vals)
    idx = p * float(n - 1)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    return sorted_vals[lo] + (idx - float(lo)) * (sorted_vals[hi] - sorted_vals[lo])


def classify_cone_regime(percentile_rank: float) -> str:
    if not math.isfinite(percentile_rank):
        return "UNKNOWN"
    if percentile_rank < 0.25:
        return "LOW_VOL"
    if percentile_rank < 0.75:
        return "NORMAL"
    if percentile_rank < 0.90:
        return "ELEVATED"
    return "STRESS"


def cone_calibration_note(horizon_bars: int) -> str:
    if horizon_bars <= 5:
        return "SHORT_HORIZON_CALIBRATED"
    if horizon_bars in (10, 15):
        return "MEDIUM_HORIZON_PERSISTENCE"
    return "LONG_HORIZON_REGIME_CLUSTERING"


def oracle_cones_context_block(
    bars: list[dict[str, Any]],
    *,
    universe: str,
    byma_gate: str | None,
    lookback_obs: int,
    min_cone_obs: int,
    as_of_idx: int,
) -> dict[str, Any]:
    """Causal empirical volatility cones block for Level 1 context."""
    effective_gate = byma_gate if byma_gate is not None else ("DEGRADED" if universe == "BYMA_LITE" else None)

    if not bars or as_of_idx < 0 or as_of_idx >= len(bars):
        return {
            "status": "ABSTAIN",
            "method": "ABSTAIN",
            "lookbackObs": lookback_obs,
            "minConeObs": min_cone_obs,
            "horizons": [
                {
                    "horizonBars": h,
                    "sampleCount": 0,
                    "currentVolAnn": None,
                    "p10VolAnn": None,
                    "p25VolAnn": None,
                    "p50VolAnn": None,
                    "p75VolAnn": None,
                    "p90VolAnn": None,
                    "percentileRank01": None,
                    "regime": "UNKNOWN",
                    "status": "ABSTAIN",
                    "calibrationNote": cone_calibration_note(h),
                }
                for h in CONE_HORIZONS
            ],
        }

    prefix = bars[: as_of_idx + 1]
    t_end = len(prefix) - 1
    has_inv, has_non_mono = check_prefix_timestamps(prefix, t_end)
    if has_inv or has_non_mono or effective_gate == "ABSTAIN":
        return {
            "status": "ABSTAIN",
            "method": "ABSTAIN",
            "lookbackObs": lookback_obs,
            "minConeObs": min_cone_obs,
            "horizons": [
                {
                    "horizonBars": h,
                    "sampleCount": 0,
                    "currentVolAnn": None,
                    "p10VolAnn": None,
                    "p25VolAnn": None,
                    "p50VolAnn": None,
                    "p75VolAnn": None,
                    "p90VolAnn": None,
                    "percentileRank01": None,
                    "regime": "UNKNOWN",
                    "status": "ABSTAIN",
                    "calibrationNote": cone_calibration_note(h),
                }
                for h in CONE_HORIZONS
            ],
        }

    daily = oracle_daily_ohlc_variances(prefix)
    sqrt_ann = math.sqrt(TRADING_DAYS_PER_YEAR)
    horizons_out: list[dict[str, Any]] = []

    for h in CONE_HORIZONS:
        sig_series = [math.nan] * len(prefix)
        for s in range(h, len(prefix)):
            if universe == "BYMA_LITE":
                _, _, s_ann = oracle_time_scaled_vol(prefix, s - h, s)
                sig_series[s] = s_ann
            else:
                cc_vals = [daily[k]["ccSquaredReturn"] for k in range(s - h + 1, s + 1)]
                vols = [float(prefix[k]["volume"]) for k in range(s - h + 1, s + 1)]
                if all(math.isfinite(v) and v >= 0.0 for v in cc_vals) and all(v > 0.0 for v in vols):
                    sig_series[s] = math.sqrt(sum(cc_vals) / float(h)) * sqrt_ann

        valid_vals = [v for v in sig_series if math.isfinite(v)]
        if len(valid_vals) > lookback_obs:
            valid_vals = valid_vals[-lookback_obs:]

        n_cnt = len(valid_vals)
        cur_vol = sig_series[t_end]
        note = cone_calibration_note(h)

        if n_cnt < min_cone_obs:
            horizons_out.append(
                {
                    "horizonBars": h,
                    "sampleCount": n_cnt,
                    "currentVolAnn": to_dto_nullable(cur_vol),
                    "p10VolAnn": None,
                    "p25VolAnn": None,
                    "p50VolAnn": None,
                    "p75VolAnn": None,
                    "p90VolAnn": None,
                    "percentileRank01": None,
                    "regime": "UNKNOWN",
                    "status": "INSUFFICIENT_HISTORY",
                    "calibrationNote": note,
                }
            )
            continue

        sorted_v = sorted(valid_vals)
        p10 = type7_quantile(sorted_v, 0.10)
        p25 = type7_quantile(sorted_v, 0.25)
        p50 = type7_quantile(sorted_v, 0.50)
        p75 = type7_quantile(sorted_v, 0.75)
        p90 = type7_quantile(sorted_v, 0.90)

        if not math.isfinite(cur_vol):
            horizons_out.append(
                {
                    "horizonBars": h,
                    "sampleCount": n_cnt,
                    "currentVolAnn": None,
                    "p10VolAnn": to_dto_nullable(p10),
                    "p25VolAnn": to_dto_nullable(p25),
                    "p50VolAnn": to_dto_nullable(p50),
                    "p75VolAnn": to_dto_nullable(p75),
                    "p90VolAnn": to_dto_nullable(p90),
                    "percentileRank01": None,
                    "regime": "UNKNOWN",
                    "status": "DEGRADED",
                    "calibrationNote": note,
                }
            )
            continue

        rank01 = float(sum(1 for v in valid_vals if v <= cur_vol)) / float(n_cnt)
        h_status = "DEGRADED" if (universe == "BYMA_LITE" and effective_gate == "DEGRADED") else "VALID"
        horizons_out.append(
            {
                "horizonBars": h,
                "sampleCount": n_cnt,
                "currentVolAnn": to_dto_nullable(cur_vol),
                "p10VolAnn": to_dto_nullable(p10),
                "p25VolAnn": to_dto_nullable(p25),
                "p50VolAnn": to_dto_nullable(p50),
                "p75VolAnn": to_dto_nullable(p75),
                "p90VolAnn": to_dto_nullable(p90),
                "percentileRank01": to_dto_nullable(rank01),
                "regime": classify_cone_regime(rank01),
                "status": h_status,
                "calibrationNote": note,
            }
        )

    by_h = {item["horizonBars"]: item["status"] for item in horizons_out}
    all_statuses = [item["status"] for item in horizons_out]

    if not all_statuses or all(st == "ABSTAIN" for st in all_statuses):
        block_status = "ABSTAIN"
    elif all(st in ("INSUFFICIENT_HISTORY", "ABSTAIN") for st in all_statuses):
        block_status = "INSUFFICIENT_HISTORY"
    elif all(by_h[ch] == "VALID" for ch in CORE_CONE_HORIZONS) and all(
        st not in ("DEGRADED", "ABSTAIN") for st in all_statuses
    ):
        block_status = "VALID"
    else:
        block_status = "DEGRADED"

    method = (
        "ABSTAIN"
        if block_status == "ABSTAIN"
        else ("TIME_SCALED_PROXY" if universe == "BYMA_LITE" else "OHLC_CAUSAL_CONES")
    )

    return {
        "status": block_status,
        "method": method,
        "lookbackObs": lookback_obs,
        "minConeObs": min_cone_obs,
        "horizons": horizons_out,
    }


def oracle_iv_collapse_guard(
    *,
    universe: str,
    implied_vol_ann: Any,
    rv_ref_vol_ann: float,
    iv_age_sessions: Any,
    absolute_floor_ann: float = DR1_IV_ABSOLUTE_FLOOR_ANN,
    ratio_threshold: float = DR1_IV_TO_RV_COLLAPSE_RATIO,
    min_rv_for_ratio_guard_ann: float = DR1_IV_RATIO_GUARD_MIN_RV_ANN,
    max_iv_staleness_sessions: int = DR1_MAX_ORATS_IV_STALENESS_SESSIONS,
) -> dict[str, Any]:
    """OPA / M&A IV Collapse Guard (Rule A absolute floor + Rule B IV/RV ratio collapse)."""
    iv = _clean_positive_float(implied_vol_ann)
    rv = _clean_positive_float(rv_ref_vol_ann)
    age = _clean_non_negative_float(iv_age_sessions)

    if universe == "BYMA_LITE":
        return {
            "status": "NOT_APPLICABLE",
            "triggered": False,
            "impliedVolAnn": None,
            "rvReferenceVolAnn": to_dto_nullable(rv),
            "ivToRvRatio": None,
            "ivAgeSessions": None,
            "isStaleIv": False,
            "absoluteFloorAnn": absolute_floor_ann,
            "ratioThreshold": ratio_threshold,
            "minRvForRatioGuardAnn": min_rv_for_ratio_guard_ann,
            "maxIvStalenessSessions": max_iv_staleness_sessions,
            "reasonCodes": ["BYMA_LITE_NO_IV_SURFACE"],
        }

    if not math.isfinite(iv):
        return {
            "status": "UNAVAILABLE",
            "triggered": False,
            "impliedVolAnn": None,
            "rvReferenceVolAnn": to_dto_nullable(rv),
            "ivToRvRatio": None,
            "ivAgeSessions": to_dto_nullable(age),
            "isStaleIv": False,
            "absoluteFloorAnn": absolute_floor_ann,
            "ratioThreshold": ratio_threshold,
            "minRvForRatioGuardAnn": min_rv_for_ratio_guard_ann,
            "maxIvStalenessSessions": max_iv_staleness_sessions,
            "reasonCodes": ["MISSING_IMPLIED_VOL"],
        }

    is_stale = math.isfinite(age) and age > float(max_iv_staleness_sessions)
    ratio = iv / rv if (math.isfinite(rv) and rv > 0.0) else math.nan
    rule_a = iv <= absolute_floor_ann
    rule_b = (
        math.isfinite(rv)
        and rv >= min_rv_for_ratio_guard_ann
        and math.isfinite(ratio)
        and ratio < ratio_threshold
    )

    if rule_a or rule_b:
        reasons = ["IV_FLOOR_MA_COLLAPSE_GUARD"]
        if rule_a:
            reasons.append("IV_ABSOLUTE_FLOOR_COLLAPSE")
        if rule_b:
            reasons.append("IV_VS_RV_RATIO_COLLAPSE")
        if is_stale:
            reasons.append("STALE_ORATS_IV30")
        return {
            "status": "BLOCKED",
            "triggered": True,
            "impliedVolAnn": to_dto_nullable(iv),
            "rvReferenceVolAnn": to_dto_nullable(rv),
            "ivToRvRatio": to_dto_nullable(ratio),
            "ivAgeSessions": to_dto_nullable(age),
            "isStaleIv": is_stale,
            "absoluteFloorAnn": absolute_floor_ann,
            "ratioThreshold": ratio_threshold,
            "minRvForRatioGuardAnn": min_rv_for_ratio_guard_ann,
            "maxIvStalenessSessions": max_iv_staleness_sessions,
            "reasonCodes": reasons,
        }

    return {
        "status": "CLEAR",
        "triggered": False,
        "impliedVolAnn": to_dto_nullable(iv),
        "rvReferenceVolAnn": to_dto_nullable(rv),
        "ivToRvRatio": to_dto_nullable(ratio),
        "ivAgeSessions": to_dto_nullable(age),
        "isStaleIv": is_stale,
        "absoluteFloorAnn": absolute_floor_ann,
        "ratioThreshold": ratio_threshold,
        "minRvForRatioGuardAnn": min_rv_for_ratio_guard_ann,
        "maxIvStalenessSessions": max_iv_staleness_sessions,
        "reasonCodes": ["STALE_ORATS_IV30"] if is_stale else ["OK"],
    }


def oracle_volatility_context_dto(inp: dict[str, Any]) -> dict[str, Any]:
    """Evaluate complete Level-1 DR-1 Volatility Context DTO from pure mathematical definitions."""
    symbol = str(inp["symbol"])
    universe = str(inp["universe"])
    bars: list[dict[str, Any]] = list(inp["bars"])
    byma_gate = inp.get("bymaLiteGateStatus")
    lookback_obs = int(inp.get("lookbackObs", 252))
    min_cone_obs = int(inp.get("minConeObs", 60))
    min_fit_obs = int(inp.get("minFitObservations", 60))
    ridge_lambda = float(inp.get("ridgeLambda", 1e-4))
    eps = float(inp.get("eps", 1e-10))
    rw_window = int(inp.get("rwWindow", DR1_RV_BASELINE_RW_WINDOW))
    as_of_idx = int(inp["asOfIndex"]) if inp.get("asOfIndex") is not None else (len(bars) - 1)

    has_bars = len(bars) > 0 and 0 <= as_of_idx < len(bars)
    if has_bars:
        has_inv, has_non_mono = check_prefix_timestamps(bars, as_of_idx)
        raw_ts = bars[as_of_idx].get("timestampUtcSec")
        as_of_utc_sec = int(raw_ts) if (is_valid_utc_sec(raw_ts) and not has_inv and not has_non_mono) else None
    else:
        has_inv, has_non_mono = False, False
        as_of_utc_sec = None

    effective_byma_gate = byma_gate if byma_gate is not None else ("DEGRADED" if universe == "BYMA_LITE" else None)

    # 1. Causal cones (never blocked by IV collapse guard)
    cones = oracle_cones_context_block(
        bars,
        universe=universe,
        byma_gate=effective_byma_gate,
        lookback_obs=lookback_obs,
        min_cone_obs=min_cone_obs,
        as_of_idx=as_of_idx,
    )

    # 2. RV_only reference (strictly OHLC, zero IV30)
    if universe == "BYMA_LITE":
        if effective_byma_gate == "ABSTAIN":
            rv_ref_source = "ILLIQUID_BYMA_LITE_BLOCKED"
            rv_ref_21d = math.nan
            rv_swing_5d = math.nan
            rv_base_20d = math.nan
        else:
            har_21 = oracle_expanding_log_har_rv_at_index(
                bars,
                universe="BYMA_LITE",
                horizon_bars=DR1_RV_REFERENCE_HORIZON_BARS,
                as_of_idx=as_of_idx,
                byma_gate=effective_byma_gate,
                min_fit_obs=min_fit_obs,
                ridge_lambda=ridge_lambda,
                eps=eps,
                rw_window=rw_window,
            )
            rv_ref_21d = har_21["forecastVolAnn"]
            rv_swing_5d = math.nan
            rv_base_20d = math.nan
            rv_ref_source = "BYMA_LITE_TIME_SCALED_60R" if math.isfinite(rv_ref_21d) else "INSUFFICIENT_HISTORY"
    else:
        har_21 = oracle_expanding_log_har_rv_at_index(
            bars,
            universe=universe,
            horizon_bars=DR1_RV_REFERENCE_HORIZON_BARS,
            as_of_idx=as_of_idx,
            byma_gate=byma_gate,
            min_fit_obs=min_fit_obs,
            ridge_lambda=ridge_lambda,
            eps=eps,
            rw_window=rw_window,
        )
        har_5 = oracle_expanding_log_har_rv_at_index(
            bars,
            universe=universe,
            horizon_bars=DR1_RV_SWING_HORIZON_BARS,
            as_of_idx=as_of_idx,
            byma_gate=byma_gate,
            min_fit_obs=min_fit_obs,
            ridge_lambda=ridge_lambda,
            eps=eps,
            rw_window=rw_window,
        )
        rv_ref_21d = har_21["forecastVolAnn"]
        rv_swing_5d = har_5["forecastVolAnn"]
        rv_base_20d = har_21["rwBaselineVolAnn"]
        rv_ref_source = "LOG_HAR_RV_EXPANDING_21D" if math.isfinite(rv_ref_21d) else "INSUFFICIENT_HISTORY"

    # 3. IV Collapse Guard
    iv_guard = oracle_iv_collapse_guard(
        universe=universe,
        implied_vol_ann=inp.get("impliedVolAnn"),
        rv_ref_vol_ann=rv_ref_21d,
        iv_age_sessions=inp.get("ivAgeSessions"),
    )

    # 4. Dual VRP block
    iv_clean = _clean_positive_float(inp.get("impliedVolAnn"))
    age_clean = _clean_non_negative_float(inp.get("ivAgeSessions"))
    raw_tenor = inp.get("impliedTenorTradingDays")
    tenor_clean = (
        _clean_positive_float(raw_tenor)
        if raw_tenor is not None
        else (float(DR1_RV_REFERENCE_HORIZON_BARS) if math.isfinite(iv_clean) else math.nan)
    )

    if universe == "BYMA_LITE":
        vrp_reasons = ["BYMA_LITE_NO_IV_SURFACE"]
        if effective_byma_gate == "ABSTAIN":
            vrp_reasons.append("ILLIQUID_BYMA_LITE_BLOCKED")
        vrp_dual = {
            "status": "NOT_SUPPORTED",
            "rvRefSource": rv_ref_source,
            "impliedVolAnn": None,
            "impliedTenorTradingDays": None,
            "ivAgeSessions": None,
            "rvRef21dVolAnn": to_dto_nullable(rv_ref_21d),
            "rvReferenceSwing5dVolAnn": to_dto_nullable(rv_swing_5d),
            "rvBaseline20dVolAnn": to_dto_nullable(rv_base_20d),
            "tenorMismatchTradingDays": None,
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "spreadRegime": "UNKNOWN",
            "reasonCodes": vrp_reasons,
        }
    elif iv_guard["triggered"]:
        vrp_dual = {
            "status": "BLOCKED_IV_COLLAPSE",
            "rvRefSource": rv_ref_source,
            "impliedVolAnn": to_dto_nullable(iv_clean),
            "impliedTenorTradingDays": to_dto_nullable(tenor_clean),
            "ivAgeSessions": to_dto_nullable(age_clean),
            "rvRef21dVolAnn": to_dto_nullable(rv_ref_21d),
            "rvReferenceSwing5dVolAnn": to_dto_nullable(rv_swing_5d),
            "rvBaseline20dVolAnn": to_dto_nullable(rv_base_20d),
            "tenorMismatchTradingDays": None,
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "spreadRegime": "UNKNOWN",
            "reasonCodes": list(iv_guard["reasonCodes"]),
        }
    elif not math.isfinite(iv_clean):
        vrp_reasons = ["MISSING_IMPLIED_VOL"]
        if not math.isfinite(rv_ref_21d):
            vrp_reasons.append("MISSING_RV_ONLY_REFERENCE")
        vrp_dual = {
            "status": "ABSTAIN",
            "rvRefSource": rv_ref_source,
            "impliedVolAnn": None,
            "impliedTenorTradingDays": None,
            "ivAgeSessions": to_dto_nullable(age_clean),
            "rvRef21dVolAnn": to_dto_nullable(rv_ref_21d),
            "rvReferenceSwing5dVolAnn": to_dto_nullable(rv_swing_5d),
            "rvBaseline20dVolAnn": to_dto_nullable(rv_base_20d),
            "tenorMismatchTradingDays": None,
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "spreadRegime": "UNKNOWN",
            "reasonCodes": vrp_reasons,
        }
    elif iv_guard["isStaleIv"]:
        vrp_reasons = ["STALE_ORATS_IV30"]
        if not math.isfinite(rv_ref_21d):
            vrp_reasons.append("MISSING_RV_ONLY_REFERENCE")
        vrp_dual = {
            "status": "ABSTAIN",
            "rvRefSource": rv_ref_source,
            "impliedVolAnn": to_dto_nullable(iv_clean),
            "impliedTenorTradingDays": to_dto_nullable(tenor_clean),
            "ivAgeSessions": to_dto_nullable(age_clean),
            "rvRef21dVolAnn": to_dto_nullable(rv_ref_21d),
            "rvReferenceSwing5dVolAnn": to_dto_nullable(rv_swing_5d),
            "rvBaseline20dVolAnn": to_dto_nullable(rv_base_20d),
            "tenorMismatchTradingDays": None,
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "spreadRegime": "UNKNOWN",
            "reasonCodes": vrp_reasons,
        }
    elif not math.isfinite(rv_ref_21d):
        vrp_dual = {
            "status": "ABSTAIN",
            "rvRefSource": rv_ref_source,
            "impliedVolAnn": to_dto_nullable(iv_clean),
            "impliedTenorTradingDays": to_dto_nullable(tenor_clean),
            "ivAgeSessions": to_dto_nullable(age_clean),
            "rvRef21dVolAnn": None,
            "rvReferenceSwing5dVolAnn": to_dto_nullable(rv_swing_5d),
            "rvBaseline20dVolAnn": to_dto_nullable(rv_base_20d),
            "tenorMismatchTradingDays": None,
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "spreadRegime": "UNKNOWN",
            "reasonCodes": ["MISSING_RV_ONLY_REFERENCE"],
        }
    else:
        eff_tenor = tenor_clean if math.isfinite(tenor_clean) else float(DR1_RV_REFERENCE_HORIZON_BARS)
        vrp_vol_spread = iv_clean - rv_ref_21d
        vrp_var_spread = iv_clean * iv_clean - rv_ref_21d * rv_ref_21d
        vrp_ratio = iv_clean / rv_ref_21d
        mismatch = abs(eff_tenor - float(DR1_RV_REFERENCE_HORIZON_BARS))
        degraded = mismatch > 5.0
        if vrp_ratio >= DR1_VRP_RICH_RATIO_THRESHOLD:
            spread_regime = "RICH_IV"
        elif vrp_ratio <= DR1_VRP_CHEAP_RATIO_THRESHOLD:
            spread_regime = "CHEAP_IV"
        else:
            spread_regime = "FAIR_IV"
        vrp_dual = {
            "status": "DEGRADED" if degraded else "VALID",
            "rvRefSource": rv_ref_source,
            "impliedVolAnn": to_dto_nullable(iv_clean),
            "impliedTenorTradingDays": to_dto_nullable(eff_tenor),
            "ivAgeSessions": to_dto_nullable(age_clean),
            "rvRef21dVolAnn": to_dto_nullable(rv_ref_21d),
            "rvReferenceSwing5dVolAnn": to_dto_nullable(rv_swing_5d),
            "rvBaseline20dVolAnn": to_dto_nullable(rv_base_20d),
            "tenorMismatchTradingDays": to_dto_nullable(mismatch),
            "vrpVolSpread": to_dto_nullable(vrp_vol_spread),
            "vrpVarianceSpread": to_dto_nullable(vrp_var_spread),
            "vrpRatio": to_dto_nullable(vrp_ratio),
            "spreadRegime": spread_regime,
            "reasonCodes": ["VRP_TENOR_MISMATCH_WARNING"] if degraded else ["OK"],
        }

    # 5. Overall status & consolidated reason codes
    if (
        effective_byma_gate == "ABSTAIN"
        or len(bars) == 0
        or (cones["status"] in ("ABSTAIN", "INSUFFICIENT_HISTORY") and vrp_dual["status"] != "VALID")
    ):
        overall_status = "ABSTAIN"
    elif iv_guard["triggered"]:
        overall_status = "BLOCKED_IV_COLLAPSE"
    elif cones["status"] == "VALID" and vrp_dual["status"] == "VALID":
        overall_status = "VALID"
    else:
        overall_status = "DEGRADED"

    top_reasons: list[str] = []
    if effective_byma_gate == "ABSTAIN":
        top_reasons.append("ILLIQUID_BYMA_LITE_BLOCKED")
    if cones["status"] == "ABSTAIN" and effective_byma_gate != "ABSTAIN":
        top_reasons.append("CONES_ABSTAIN")
    elif cones["status"] == "INSUFFICIENT_HISTORY":
        top_reasons.append("INSUFFICIENT_CONE_HISTORY")
    elif cones["method"] == "TIME_SCALED_PROXY":
        top_reasons.append("BYMA_LITE_TIME_SCALED_CONES")
    elif cones["status"] == "DEGRADED":
        top_reasons.append("PARTIAL_CONE_HISTORY")
    for rc in iv_guard["reasonCodes"]:
        if rc != "OK":
            top_reasons.append(rc)
    for rc in vrp_dual["reasonCodes"]:
        if rc != "OK":
            top_reasons.append(rc)
    top_reasons = dedupe_codes(top_reasons) or ["OK"]

    return {
        "asOfUtcSec": as_of_utc_sec,
        "timestampUnit": "UTC_SECONDS",
        "symbol": symbol,
        "universe": universe,
        "overallStatus": overall_status,
        "reasonCodes": top_reasons,
        "cones": cones,
        "ivCollapseGuard": iv_guard,
        "vrpDual": vrp_dual,
        "governance": dict(DR1_LEVEL1_CONTEXT_GOVERNANCE),
    }


def _splitmix64(x: int) -> int:
    z = (x + 0x9E3779B97F4A7C15) & 0xFFFFFFFFFFFFFFFF
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & 0xFFFFFFFFFFFFFFFF
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & 0xFFFFFFFFFFFFFFFF
    return (z ^ (z >> 31)) & 0xFFFFFFFFFFFFFFFF


def _det_norm(seed: int, step: int) -> tuple[float, float]:
    """Deterministic pure-arithmetic SplitMix64 + Box-Muller standard normal pair."""
    h1 = _splitmix64(seed * 1_000_003 + step * 2 + 1)
    h2 = _splitmix64(seed * 1_000_003 + step * 2 + 2)
    denom = float(1 << 53)
    u1 = max(1e-12, min(1.0 - 1e-12, float(h1 >> 11) / denom))
    u2 = max(1e-12, min(1.0 - 1e-12, float(h2 >> 11) / denom))
    r = math.sqrt(-2.0 * math.log(u1))
    theta = 2.0 * math.pi * u2
    return r * math.cos(theta), r * math.sin(theta)


def _build_synthetic_bars(
    n_bars: int,
    *,
    seed: int,
    vol_schedule_fn: Any,
    start_price: float = 100.0,
    conversion_ratio: float | None = None,
    zero_vol_cluster_mod10: tuple[int, ...] = (),
) -> list[dict[str, Any]]:
    """Build deterministic OHLCV bars in UTC seconds with optional zero-volume pauses."""
    bars: list[dict[str, Any]] = []
    px = start_price
    for t in range(n_bars):
        ts = BASE_EPOCH_SEC + t * DAY_SECONDS
        if zero_vol_cluster_mod10 and (t % 10 in zero_vol_cluster_mod10) and 0 < t < n_bars - 4:
            c_flat = round(px, 6)
            row_flat: dict[str, Any] = {
                "timestampUtcSec": ts,
                "open": c_flat,
                "high": c_flat,
                "low": c_flat,
                "close": c_flat,
                "volume": 0.0,
                "isOfficialTradingDay": True,
                "isMissingBar": False,
            }
            if conversion_ratio is not None:
                row_flat["conversionRatio"] = conversion_ratio
            bars.append(row_flat)
            continue

        sigma_d = float(vol_schedule_fn(t, n_bars))
        z1, z2 = _det_norm(seed, t + 1)
        r_on = 0.45 * sigma_d * z1
        r_oc = 0.85 * sigma_d * z2
        o_px = max(2.0, px * math.exp(r_on))
        c_px = max(2.0, o_px * math.exp(r_oc))
        wick_mult = 0.55 * sigma_d * (0.6 + 0.4 * abs(z1 + z2))
        hi_px = max(o_px, c_px) * math.exp(wick_mult)
        lo_px = min(o_px, c_px) * math.exp(-0.85 * wick_mult)
        vol = round(850_000.0 * (1.0 + 16.0 * sigma_d + 0.15 * abs(z1)), 2)

        row: dict[str, Any] = {
            "timestampUtcSec": ts,
            "open": round(o_px, 6),
            "high": round(hi_px, 6),
            "low": round(lo_px, 6),
            "close": round(c_px, 6),
            "volume": vol,
            "isOfficialTradingDay": True,
            "isMissingBar": False,
        }
        if conversion_ratio is not None:
            row["conversionRatio"] = conversion_ratio
        bars.append(row)
        px = c_px
    return bars


def generate_fixture_payload() -> dict[str, Any]:
    # Case 1: US_FULL valid history (~360 bars), RICH_IV (vrpRatio >= 1.15), fresh ORATS IV30
    bars_us_rich = _build_synthetic_bars(
        360,
        seed=701,
        vol_schedule_fn=lambda t, _: 0.011 + 0.008 * (0.5 + 0.5 * math.sin(0.08 * t)),
        start_price=185.0,
    )

    # Case 2: US_INDEX (SPY) low realized vol (~11% ann), IV30 = 0.12 -> FAIR_IV, guard CLEAR
    bars_spy_low_vol = _build_synthetic_bars(
        360,
        seed=702,
        vol_schedule_fn=lambda t, _: 0.0062 + 0.0022 * (0.5 + 0.5 * math.cos(0.07 * t)),
        start_price=510.0,
    )

    # Case 3: US_FULL cash buyout OPA/M&A -> IV30 = 0.01 (<= 4% absolute floor, also ratio < 0.25)
    bars_cern_floor = _build_synthetic_bars(
        360,
        seed=703,
        vol_schedule_fn=lambda t, _: 0.012 + 0.007 * (0.5 + 0.5 * math.sin(0.09 * t)),
        start_price=92.0,
    )

    # Case 4: US_FULL high RV (~0.35 ann >= 0.10) with IV30 = 0.06 (> 4% floor, ratio < 0.25 -> Rule B ONLY)
    bars_atvi_ratio = _build_synthetic_bars(
        360,
        seed=704,
        vol_schedule_fn=lambda t, _: 0.020 + 0.008 * (0.5 + 0.5 * math.cos(0.06 * t)),
        start_price=78.0,
    )

    # Case 5: US_FULL valid history, normal IV30, stale ivAgeSessions = 8 (> 5)
    bars_msft_stale = _build_synthetic_bars(
        360,
        seed=705,
        vol_schedule_fn=lambda t, _: 0.012 + 0.006 * (0.5 + 0.5 * math.sin(0.075 * t)),
        start_price=415.0,
    )

    # Case 6: US_FULL valid history, missing ORATS IV30 (impliedVolAnn = None)
    bars_qqq_missing = _build_synthetic_bars(
        360,
        seed=706,
        vol_schedule_fn=lambda t, _: 0.010 + 0.007 * (0.5 + 0.5 * math.cos(0.085 * t)),
        start_price=445.0,
    )

    # Case 7: ADR_DUAL (GGAL) with conversionRatio = 10.0, valid ORATS IV30, expanding 21d + 5d HAR-RV
    bars_ggal_adr = _build_synthetic_bars(
        360,
        seed=707,
        vol_schedule_fn=lambda t, _: 0.024 + 0.012 * (0.5 + 0.5 * math.sin(0.08 * t)),
        start_price=32.0,
        conversion_ratio=10.0,
    )

    # Case 8: BYMA_LITE DEGRADED (~30% zero-volume sessions), time-scaled 60r proxy, no IV surface
    bars_byma_degraded = _build_synthetic_bars(
        360,
        seed=708,
        vol_schedule_fn=lambda t, _: 0.018 + 0.008 * (0.5 + 0.5 * math.cos(0.07 * t)),
        start_price=1450.0,
        zero_vol_cluster_mod10=(3, 4, 5),
    )

    # Case 9: BYMA_LITE ABSTAIN + short history (40 bars < 60)
    bars_byma_abstain = _build_synthetic_bars(
        40,
        seed=709,
        vol_schedule_fn=lambda t, _: 0.025 + 0.006 * (0.5 + 0.5 * math.sin(0.15 * t)),
        start_price=420.0,
        zero_vol_cluster_mod10=(2, 3, 4, 6, 7),
    )

    raw_cases: dict[str, dict[str, Any]] = {
        "case_1_us_full_valid_rich_iv": {
            "symbol": "AAPL",
            "universe": "US_FULL",
            "bars": bars_us_rich,
            "impliedVolAnn": 0.28,
            "ivAgeSessions": 0,
            "impliedTenorTradingDays": 21,
            "bymaLiteGateStatus": None,
        },
        "case_2_us_index_low_vol_valid_fair_iv": {
            "symbol": "SPY",
            "universe": "US_INDEX",
            "bars": bars_spy_low_vol,
            "impliedVolAnn": 0.12,
            "ivAgeSessions": 1,
            "impliedTenorTradingDays": 21,
            "bymaLiteGateStatus": None,
        },
        "case_3_us_full_ma_iv_absolute_floor_collapse": {
            "symbol": "CERN",
            "universe": "US_FULL",
            "bars": bars_cern_floor,
            "impliedVolAnn": 0.01,
            "ivAgeSessions": 0,
            "impliedTenorTradingDays": 21,
            "bymaLiteGateStatus": None,
        },
        "case_4_us_full_ma_iv_ratio_collapse": {
            "symbol": "ATVI",
            "universe": "US_FULL",
            "bars": bars_atvi_ratio,
            "impliedVolAnn": 0.06,
            "ivAgeSessions": 0,
            "impliedTenorTradingDays": 21,
            "bymaLiteGateStatus": None,
        },
        "case_5_us_full_stale_orats_iv30": {
            "symbol": "MSFT",
            "universe": "US_FULL",
            "bars": bars_msft_stale,
            "impliedVolAnn": 0.26,
            "ivAgeSessions": 8,
            "impliedTenorTradingDays": 21,
            "bymaLiteGateStatus": None,
        },
        "case_6_us_full_missing_orats_iv30": {
            "symbol": "QQQ",
            "universe": "US_FULL",
            "bars": bars_qqq_missing,
            "impliedVolAnn": None,
            "ivAgeSessions": None,
            "impliedTenorTradingDays": None,
            "bymaLiteGateStatus": None,
        },
        "case_7_adr_dual_valid": {
            "symbol": "GGAL",
            "universe": "ADR_DUAL",
            "bars": bars_ggal_adr,
            "impliedVolAnn": 0.36,
            "ivAgeSessions": 0,
            "impliedTenorTradingDays": 21,
            "bymaLiteGateStatus": None,
        },
        "case_8_byma_lite_degraded_time_scaled": {
            "symbol": "MIRG",
            "universe": "BYMA_LITE",
            "bars": bars_byma_degraded,
            "impliedVolAnn": None,
            "ivAgeSessions": None,
            "impliedTenorTradingDays": None,
            "bymaLiteGateStatus": "DEGRADED",
        },
        "case_9_byma_lite_abstain_and_short_history": {
            "symbol": "INVJ",
            "universe": "BYMA_LITE",
            "bars": bars_byma_abstain,
            "impliedVolAnn": None,
            "ivAgeSessions": None,
            "impliedTenorTradingDays": None,
            "bymaLiteGateStatus": "ABSTAIN",
        },
    }

    cases: dict[str, Any] = {}
    for case_name, case_inp in raw_cases.items():
        cases[case_name] = {
            "input": case_inp,
            "expected": oracle_volatility_context_dto(case_inp),
        }

    return {"cases": cases}


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate F3-7 DR-1 Level 1 Volatility Context reference fixture."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Optional output path (defaults to fixtures/dr1_volatility_context_reference.json).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = _parse_args(argv)
    repo_root = Path(__file__).resolve().parent.parent
    fixture_path = (
        args.out
        if args.out is not None
        else (repo_root / "fixtures" / "dr1_volatility_context_reference.json")
    )

    payload = generate_fixture_payload()
    canonical_payload = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
    payload_sha256 = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()

    document = {
        "schemaVersion": "dr1-volatility-context-reference-v1",
        "generator": "tools/gen_dr1_volatility_context_fixture.py",
        "tolerance": 1e-9,
        "payloadSha256": payload_sha256,
        "payload": payload,
    }

    serialized = json.dumps(document, indent=2, sort_keys=True, allow_nan=False) + "\n"
    fixture_path.parent.mkdir(parents=True, exist_ok=True)
    with fixture_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(serialized)

    display_path = (
        fixture_path.relative_to(repo_root).as_posix()
        if fixture_path.is_relative_to(repo_root)
        else str(fixture_path)
    )
    print(
        f"Generated {display_path} "
        f"(cases={len(payload['cases'])}, sha256={payload_sha256})"
    )


if __name__ == "__main__":
    main()
