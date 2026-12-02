#!/usr/bin/env python3
"""
Pieza F3-4 — Oraculo independiente en Python 3 stdlib para el Motor Causal de Volatilidad,
Pronostico Log-HAR-RV, Conos Causales y Alineacion VRP (DR-1 Core):
  - Estimadores causales diarios OHLC (close-to-close^2, overnight^2, Parkinson, Garman-Klass,
    Rogers-Satchell, Garman-Klass + salto overnight) y volatilidades moviles anualizadas
    (incluyendo Yang-Zhang 2000 y volatilidad escalada por tiempo entre operaciones).
  - Pronosticador causal Log-HAR-RV (Corsi 2009) para H in {2, 5, 10, 15} resuelto de forma
    independiente mediante factorizacion simetrica LDL^T sobre ecuaciones normales Ridge 4x4,
    correccion log-normal de Jensen y politica honesta para BYMA_LITE (DEGRADED / ABSTAIN).
  - Conos causales empiricos en horizontes {2, 5, 10, 15, 21, 60} con cuantiles Type-7 y
    clasificacion determinista de regimen (LOW_VOL, NORMAL, ELEVATED, STRESS, UNKNOWN).
  - Alineacion VRP con control de descalce de tenor (> 5 ruedas -> DEGRADED) y bloqueo BYMA_LITE.

Restricciones estrictas:
  - Solo libreria estandar de Python (`argparse`, `hashlib`, `json`, `math`, `pathlib`, `typing`).
  - Cero red, cero reloj del sistema, cero invocacion de codigo TypeScript.
  - Serializacion determinista UTF-8, LF (`newline="\\n"`), `allow_nan=False`, `sort_keys=True`.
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
BASE_EPOCH_SEC = 1_704_153_600  # 2024-01-02T00:00:00Z fijo determinista
DAY_SECONDS = 86_400

VOLATILITY_HORIZONS = (2, 5, 10, 15)
CONE_HORIZONS = (2, 5, 10, 15, 21, 60)

CONTEXT_GOVERNANCE = {
    "regimeTag": "CONTEXT_ONLY",
    "executionAuthorized": False,
}

EXPERIMENTAL_GOVERNANCE = {
    "regimeTag": "EXPERIMENT_ONLY",
    "executionAuthorized": False,
    "validationStage": "UNVALIDATED_CORE",
}


def to_dto_nullable(val: float | None) -> float | None:
    if val is None or not math.isfinite(val):
        return None
    return 0.0 if val == 0.0 else float(val)


def is_valid_utc_sec(ts: Any) -> bool:
    return (
        isinstance(ts, int)
        and not isinstance(ts, bool)
        and 0 < ts < MAX_UTC_SEC_EXCLUSIVE
    )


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


def oracle_daily_ohlc_variances(bars: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Implementacion explicita por definicion de libro de texto para varianzas diarias OHLC."""
    ln2 = math.log(2.0)
    pk_denom = 4.0 * ln2
    gk_coeff = 2.0 * ln2 - 1.0

    out: list[dict[str, Any]] = []
    max_valid_ts = -math.inf
    prev_valid = False
    prev_close = math.nan

    for t, bar in enumerate(bars):
        raw_ts = bar.get("timestampUtcSec")
        ts_ok = is_valid_utc_sec(raw_ts)
        prev_raw_ts = None if t == 0 else bars[t - 1].get("timestampUtcSec")
        prev_ts_ok = True if t == 0 else is_valid_utc_sec(prev_raw_ts)
        monotonic = (
            ts_ok
            and float(raw_ts) > max_valid_ts
            and (t == 0 or (prev_ts_ok and int(raw_ts) > int(prev_raw_ts)))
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
                    "parkinsonVar": math.nan,
                    "garmanKlassVar": math.nan,
                    "rogersSatchellVar": math.nan,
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
        pk_var = (u_hl * u_hl) / pk_denom
        gk_var = 0.5 * u_hl * u_hl - gk_coeff * u_co * u_co
        rs_var = math.log(h / c) * math.log(h / o) + math.log(l / c) * math.log(l / o)

        if t > 0 and prev_valid and math.isfinite(prev_close) and prev_close > 0.0:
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
                "parkinsonVar": pk_var,
                "garmanKlassVar": gk_var,
                "rogersSatchellVar": rs_var,
                "gkWithOvernightVar": gk_on,
                "isValidOhlc": True,
            }
        )
        prev_valid = True
        prev_close = c

    return out


def oracle_daily_ohlc_variances_dto(bars: list[dict[str, Any]]) -> list[dict[str, Any]]:
    raw = oracle_daily_ohlc_variances(bars)
    return [
        {
            "timestampUtcSec": int(p["timestampUtcSec"]) if math.isfinite(float(p["timestampUtcSec"])) else None,
            "ccSquaredReturn": to_dto_nullable(p["ccSquaredReturn"]),
            "overnightSquaredReturn": to_dto_nullable(p["overnightSquaredReturn"]),
            "parkinsonVar": to_dto_nullable(p["parkinsonVar"]),
            "garmanKlassVar": to_dto_nullable(p["garmanKlassVar"]),
            "rogersSatchellVar": to_dto_nullable(p["rogersSatchellVar"]),
            "gkWithOvernightVar": to_dto_nullable(p["gkWithOvernightVar"]),
            "isValidOhlc": bool(p["isValidOhlc"]),
        }
        for p in raw
    ]


def oracle_yang_zhang_annual(window_bars: list[dict[str, Any]]) -> float:
    """Yang & Zhang (2000) sobre N + 1 barras OHLC con volumen > 0."""
    n = len(window_bars) - 1
    if n < 2:
        return math.nan
    for b in window_bars:
        if not is_valid_single_ohlc(b) or float(b["volume"]) == 0.0:
            return math.nan

    o_jumps: list[float] = []
    c_intraday: list[float] = []
    rs_terms: list[float] = []

    for i in range(1, len(window_bars)):
        prev_c = float(window_bars[i - 1]["close"])
        o = float(window_bars[i]["open"])
        h = float(window_bars[i]["high"])
        l = float(window_bars[i]["low"])
        c = float(window_bars[i]["close"])
        o_jumps.append(math.log(o / prev_c))
        c_intraday.append(math.log(c / o))
        rs_terms.append(math.log(h / c) * math.log(h / o) + math.log(l / c) * math.log(l / o))

    mean_o = sum(o_jumps) / float(n)
    mean_c = sum(c_intraday) / float(n)
    var_o = sum((x - mean_o) ** 2 for x in o_jumps) / float(n - 1)
    var_c = sum((x - mean_c) ** 2 for x in c_intraday) / float(n - 1)
    var_rs = sum(rs_terms) / float(n)
    k_w = 0.34 / (1.34 + float(n + 1) / float(n - 1))
    yz_var = var_o + k_w * var_c + (1.0 - k_w) * var_rs
    if not math.isfinite(yz_var) or yz_var < 0.0:
        return math.nan
    return math.sqrt(yz_var * TRADING_DAYS_PER_YEAR)


def oracle_time_scaled_vol(
    bars: list[dict[str, Any]],
    start_idx: int,
    end_idx: int,
) -> tuple[int, float, float]:
    """Devuelve (observation_count, sigma_daily, sigma_annual) escalada por intervalos entre trades."""
    if start_idx < 0 or end_idx >= len(bars) or end_idx < start_idx:
        return 0, math.nan, math.nan

    last_ts = -math.inf
    for idx in range(0, end_idx + 1):
        b = bars[idx]
        ts = b.get("timestampUtcSec")
        if not is_valid_utc_sec(ts) or float(ts) <= last_ts:
            return 0, math.nan, math.nan
        last_ts = float(ts)

    official_sessions: list[tuple[bool, float, float]] = []
    for idx in range(start_idx, end_idx + 1):
        b = bars[idx]
        is_off = True if b.get("isOfficialTradingDay") is None else bool(b["isOfficialTradingDay"])
        if not is_off:
            continue
        is_miss = b.get("isMissingBar") is True
        if is_miss:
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
    for s_pos, (is_miss, nv, c_px) in enumerate(official_sessions):
        if is_miss or nv == 0.0:
            continue
        traded.append((s_pos, c_px))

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


def oracle_rolling_volatilities_dto(
    bars: list[dict[str, Any]],
    window_bars: int = 20,
) -> list[dict[str, Any]]:
    daily = oracle_daily_ohlc_variances(bars)
    sqrt_ann = math.sqrt(TRADING_DAYS_PER_YEAR)
    out: list[dict[str, Any]] = []

    for t in range(len(bars)):
        raw_ts = bars[t].get("timestampUtcSec")
        ts_dto = int(raw_ts) if is_valid_utc_sec(raw_ts) else None

        pk_ann = math.nan
        gk_ann = math.nan
        rs_ann = math.nan
        if window_bars >= 2 and t >= window_bars - 1:
            sl_daily = daily[t - window_bars + 1 : t + 1]
            sl_bars = bars[t - window_bars + 1 : t + 1]
            if all(p["isValidOhlc"] and float(b["volume"]) > 0.0 for p, b in zip(sl_daily, sl_bars)):
                pk_ann = math.sqrt(sum(p["parkinsonVar"] for p in sl_daily) / window_bars) * sqrt_ann
                gk_ann = math.sqrt(sum(p["garmanKlassVar"] for p in sl_daily) / window_bars) * sqrt_ann
                rs_ann = math.sqrt(sum(p["rogersSatchellVar"] for p in sl_daily) / window_bars) * sqrt_ann

        cc_ann = math.nan
        yz_ann = math.nan
        ts_ann = math.nan
        if window_bars >= 2 and t >= window_bars:
            sl_cc_pts = daily[t - window_bars + 1 : t + 1]
            sl_cc_bars = bars[t - window_bars + 1 : t + 1]
            if all(
                p["isValidOhlc"] and float(b["volume"]) > 0.0 and math.isfinite(p["ccSquaredReturn"])
                for p, b in zip(sl_cc_pts, sl_cc_bars)
            ):
                cc_ann = math.sqrt(sum(p["ccSquaredReturn"] for p in sl_cc_pts) / window_bars) * sqrt_ann

            yz_slice_pts = daily[t - window_bars : t + 1]
            if all(p["isValidOhlc"] for p in yz_slice_pts):
                yz_ann = oracle_yang_zhang_annual(bars[t - window_bars : t + 1])

            _, _, ts_ann = oracle_time_scaled_vol(bars, t - window_bars, t)

        out.append(
            {
                "timestampUtcSec": ts_dto,
                "timestampUnit": "UTC_SECONDS",
                "windowBars": window_bars,
                "ccVolAnn": to_dto_nullable(cc_ann),
                "parkinsonVolAnn": to_dto_nullable(pk_ann),
                "garmanKlassVolAnn": to_dto_nullable(gk_ann),
                "rogersSatchellVolAnn": to_dto_nullable(rs_ann),
                "yangZhangVolAnn": to_dto_nullable(yz_ann),
                "timeScaledVolAnn": to_dto_nullable(ts_ann),
                "governance": dict(CONTEXT_GOVERNANCE),
            }
        )
    return out


def solve_gauss_partial_pivot_4x4(mat_a: list[list[float]], vec_b: list[float]) -> list[float] | None:
    """Eliminacion Gaussiana 4x4 con pivoteo parcial determinista."""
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


def oracle_har_forecast_series_dto(
    bars: list[dict[str, Any]],
    config: dict[str, Any],
) -> list[dict[str, Any]]:
    universe = str(config["universe"])
    horizon = int(config["horizonBars"])
    train_window = int(config.get("trainWindow", 252))
    expanding = bool(config.get("expandingWindow", False))
    min_fit = int(config.get("minFitObservations", 60))
    ridge_lambda = float(config.get("ridgeLambda", 1e-4))
    eps = float(config.get("eps", 1e-10))
    rw_window = int(config.get("rwWindow", 20))
    gate = config.get("bymaLiteGateStatus")
    byma_max_sessions = int(config.get("bymaLiteMaxSessions", 60))

    daily = oracle_daily_ohlc_variances(bars)
    n = len(bars)

    # Regresores causales en log-varianza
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

    out: list[dict[str, Any]] = []
    seen_invalid_ts = False
    seen_non_mono = False
    last_ts = -math.inf

    for t in range(n):
        raw_ts = bars[t].get("timestampUtcSec")
        if not is_valid_utc_sec(raw_ts):
            seen_invalid_ts = True
        elif float(raw_ts) <= last_ts:
            seen_non_mono = True
        else:
            last_ts = float(raw_ts)

        as_of_dto = int(raw_ts) if is_valid_utc_sec(raw_ts) and not seen_invalid_ts else None
        default_mode = (
            "BYMA_LITE_TIME_SCALED_PROXY"
            if (universe == "BYMA_LITE" and gate != "ENABLED")
            else "LOG_HAR_OLS_RIDGE"
        )

        if seen_invalid_ts or seen_non_mono:
            reason = "INVALID_TIMESTAMP_UTC_SEC" if seen_invalid_ts else "NON_MONOTONIC_TIMESTAMPS"
            out.append(
                {
                    "asOfUtcSec": None if seen_invalid_ts else as_of_dto,
                    "timestampUnit": "UTC_SECONDS",
                    "universe": universe,
                    "horizonBars": horizon,
                    "status": "ABSTAIN",
                    "estimatorMode": default_mode,
                    "fitSampleSize": 0,
                    "intercept": None,
                    "betaDaily": None,
                    "betaWeekly": None,
                    "betaMonthly": None,
                    "residualVariance": None,
                    "forecastDailyVariance": None,
                    "forecastVolAnn": None,
                    "rwBaselineDailyVariance": None,
                    "rwBaselineVolAnn": None,
                    "reasonCodes": [reason],
                    "governance": dict(EXPERIMENTAL_GOVERNANCE),
                }
            )
            continue

        if gate == "ABSTAIN":
            out.append(
                {
                    "asOfUtcSec": as_of_dto,
                    "timestampUnit": "UTC_SECONDS",
                    "universe": universe,
                    "horizonBars": horizon,
                    "status": "ABSTAIN",
                    "estimatorMode": "BYMA_LITE_TIME_SCALED_PROXY" if universe == "BYMA_LITE" else "LOG_HAR_OLS_RIDGE",
                    "fitSampleSize": 0,
                    "intercept": None,
                    "betaDaily": None,
                    "betaWeekly": None,
                    "betaMonthly": None,
                    "residualVariance": None,
                    "forecastDailyVariance": None,
                    "forecastVolAnn": None,
                    "rwBaselineDailyVariance": None,
                    "rwBaselineVolAnn": None,
                    "reasonCodes": ["ILLIQUID_BYMA_LITE_BLOCKED"],
                    "governance": dict(EXPERIMENTAL_GOVERNANCE),
                }
            )
            continue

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

        if universe == "BYMA_LITE" and (gate == "DEGRADED" or has_zero_vol):
            obs_cnt, sig_d, sig_ann = oracle_time_scaled_vol(bars, win_start_byma, t)
            if not math.isfinite(sig_d) or not math.isfinite(sig_ann):
                out.append(
                    {
                        "asOfUtcSec": as_of_dto,
                        "timestampUnit": "UTC_SECONDS",
                        "universe": universe,
                        "horizonBars": horizon,
                        "status": "ABSTAIN",
                        "estimatorMode": "BYMA_LITE_TIME_SCALED_PROXY",
                        "fitSampleSize": obs_cnt,
                        "intercept": None,
                        "betaDaily": None,
                        "betaWeekly": None,
                        "betaMonthly": None,
                        "residualVariance": None,
                        "forecastDailyVariance": None,
                        "forecastVolAnn": None,
                        "rwBaselineDailyVariance": None,
                        "rwBaselineVolAnn": None,
                        "reasonCodes": [
                            "BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK",
                            "INSUFFICIENT_TIME_SCALED_OBSERVATIONS",
                        ],
                        "governance": dict(EXPERIMENTAL_GOVERNANCE),
                    }
                )
            else:
                var_d = sig_d * sig_d
                out.append(
                    {
                        "asOfUtcSec": as_of_dto,
                        "timestampUnit": "UTC_SECONDS",
                        "universe": universe,
                        "horizonBars": horizon,
                        "status": "DEGRADED",
                        "estimatorMode": "BYMA_LITE_TIME_SCALED_PROXY",
                        "fitSampleSize": obs_cnt,
                        "intercept": None,
                        "betaDaily": None,
                        "betaWeekly": None,
                        "betaMonthly": None,
                        "residualVariance": None,
                        "forecastDailyVariance": to_dto_nullable(var_d),
                        "forecastVolAnn": to_dto_nullable(sig_ann),
                        "rwBaselineDailyVariance": to_dto_nullable(var_d),
                        "rwBaselineVolAnn": to_dto_nullable(sig_ann),
                        "reasonCodes": ["BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK"],
                        "governance": dict(EXPERIMENTAL_GOVERNANCE),
                    }
                )
            continue

        # Baseline RW causal en t
        rw_var = math.nan
        rw_ann = math.nan
        if t >= rw_window - 1:
            cc_sl = [daily[k]["ccSquaredReturn"] for k in range(t - rw_window + 1, t + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in cc_sl):
                rw_var = sum(cc_sl) / float(rw_window)
                rw_ann = math.sqrt(TRADING_DAYS_PER_YEAR * rw_var)

        # Conjunto estrictamente causal s <= t - H
        pairs: list[tuple[float, float, float, float]] = []
        for s in range(0, t - horizon + 1):
            if not (math.isfinite(xd[s]) and math.isfinite(xw[s]) and math.isfinite(xm[s])):
                continue
            fut_cc = [daily[u]["ccSquaredReturn"] for u in range(s + 1, s + horizon + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in fut_cc):
                y_s = math.log(sum(fut_cc) / float(horizon) + eps)
                pairs.append((xd[s], xw[s], xm[s], y_s))

        if not expanding and len(pairs) > train_window:
            pairs = pairs[-train_window:]

        curr_ok = math.isfinite(xd[t]) and math.isfinite(xw[t]) and math.isfinite(xm[t])
        if len(pairs) < min_fit or not curr_ok:
            reasons: list[str] = []
            if len(pairs) < min_fit:
                reasons.append("INSUFFICIENT_FIT_OBSERVATIONS")
            if not curr_ok:
                reasons.append("INVALID_CURRENT_REGRESSORS")
            out.append(
                {
                    "asOfUtcSec": as_of_dto,
                    "timestampUnit": "UTC_SECONDS",
                    "universe": universe,
                    "horizonBars": horizon,
                    "status": "ABSTAIN",
                    "estimatorMode": "LOG_HAR_OLS_RIDGE",
                    "fitSampleSize": len(pairs),
                    "intercept": None,
                    "betaDaily": None,
                    "betaWeekly": None,
                    "betaMonthly": None,
                    "residualVariance": None,
                    "forecastDailyVariance": None,
                    "forecastVolAnn": None,
                    "rwBaselineDailyVariance": to_dto_nullable(rw_var),
                    "rwBaselineVolAnn": to_dto_nullable(rw_ann),
                    "reasonCodes": reasons,
                    "governance": dict(EXPERIMENTAL_GOVERNANCE),
                }
            )
            continue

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
            out.append(
                {
                    "asOfUtcSec": as_of_dto,
                    "timestampUnit": "UTC_SECONDS",
                    "universe": universe,
                    "horizonBars": horizon,
                    "status": "ABSTAIN",
                    "estimatorMode": "LOG_HAR_OLS_RIDGE",
                    "fitSampleSize": len(pairs),
                    "intercept": None,
                    "betaDaily": None,
                    "betaWeekly": None,
                    "betaMonthly": None,
                    "residualVariance": None,
                    "forecastDailyVariance": None,
                    "forecastVolAnn": None,
                    "rwBaselineDailyVariance": to_dto_nullable(rw_var),
                    "rwBaselineVolAnn": to_dto_nullable(rw_ann),
                    "reasonCodes": ["SINGULAR_HAR_DESIGN_MATRIX"],
                    "governance": dict(EXPERIMENTAL_GOVERNANCE),
                }
            )
            continue

        b0, bd, bw, bm = betas
        rss = sum((p_y - (b0 + bd * p_xd + bw * p_xw + bm * p_xm)) ** 2 for p_xd, p_xw, p_xm, p_y in pairs)
        sigma2_res = rss / float(len(pairs) - 4)
        y_hat_t = b0 + bd * xd[t] + bw * xw[t] + bm * xm[t]
        f_var = max(eps, math.exp(y_hat_t + 0.5 * sigma2_res) - eps)
        f_vol = math.sqrt(TRADING_DAYS_PER_YEAR * f_var)

        out.append(
            {
                "asOfUtcSec": as_of_dto,
                "timestampUnit": "UTC_SECONDS",
                "universe": universe,
                "horizonBars": horizon,
                "status": "VALID",
                "estimatorMode": "LOG_HAR_OLS_RIDGE",
                "fitSampleSize": len(pairs),
                "intercept": to_dto_nullable(b0),
                "betaDaily": to_dto_nullable(bd),
                "betaWeekly": to_dto_nullable(bw),
                "betaMonthly": to_dto_nullable(bm),
                "residualVariance": to_dto_nullable(sigma2_res),
                "forecastDailyVariance": to_dto_nullable(f_var),
                "forecastVolAnn": to_dto_nullable(f_vol),
                "rwBaselineDailyVariance": to_dto_nullable(rw_var),
                "rwBaselineVolAnn": to_dto_nullable(rw_ann),
                "reasonCodes": ["OK"],
                "governance": dict(EXPERIMENTAL_GOVERNANCE),
            }
        )

    return out


def type7_quantile(sorted_vals: list[float], p: float) -> float:
    n = len(sorted_vals)
    idx = p * float(n - 1)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    return sorted_vals[lo] + (idx - float(lo)) * (sorted_vals[hi] - sorted_vals[lo])


def classify_regime(pr: float) -> str:
    if not math.isfinite(pr):
        return "UNKNOWN"
    if pr < 0.25:
        return "LOW_VOL"
    if pr < 0.75:
        return "NORMAL"
    if pr < 0.90:
        return "ELEVATED"
    return "STRESS"


def oracle_volatility_cones_dto(
    bars: list[dict[str, Any]],
    options: dict[str, Any] | None = None,
) -> dict[str, Any]:
    opts = options or {}
    universe = str(opts.get("universe", "US_FULL"))
    horizons = [int(h) for h in opts.get("horizons", list(CONE_HORIZONS))]
    lookback = int(opts.get("lookbackObs", 252))
    min_obs = int(opts.get("minConeObs", 60))
    gate = opts.get("bymaLiteGateStatus")
    as_of_idx = int(opts.get("asOfIndex", len(bars) - 1))

    prefix = bars[: as_of_idx + 1]
    daily = oracle_daily_ohlc_variances(prefix)
    t_end = len(prefix) - 1

    # Verificar monotonia de timestamps en el prefijo
    broken = False
    last_ts = -math.inf
    for b in prefix:
        ts = b.get("timestampUtcSec")
        if not is_valid_utc_sec(ts) or float(ts) <= last_ts:
            broken = True
            break
        last_ts = float(ts)

    raw_ts_end = prefix[t_end].get("timestampUtcSec") if t_end >= 0 else None
    as_of_dto = int(raw_ts_end) if (raw_ts_end is not None and is_valid_utc_sec(raw_ts_end) and not broken) else None

    if broken or gate == "ABSTAIN":
        return {
            "asOfUtcSec": as_of_dto,
            "timestampUnit": "UTC_SECONDS",
            "universe": universe,
            "lookbackObs": lookback,
            "minConeObs": min_obs,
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
                }
                for h in horizons
            ],
            "governance": dict(CONTEXT_GOVERNANCE),
        }

    horizons_out: list[dict[str, Any]] = []
    sqrt_ann = math.sqrt(TRADING_DAYS_PER_YEAR)

    for h in horizons:
        sig_series: list[float] = [math.nan] * len(prefix)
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
        if len(valid_vals) > lookback:
            valid_vals = valid_vals[-lookback:]

        n_cnt = len(valid_vals)
        cur_vol = sig_series[t_end]

        if n_cnt < min_obs:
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
                }
            )
            continue

        rank01 = float(sum(1 for v in valid_vals if v <= cur_vol)) / float(n_cnt)
        status = "DEGRADED" if (universe == "BYMA_LITE" and gate == "DEGRADED") else "VALID"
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
                "regime": classify_regime(rank01),
                "status": status,
            }
        )

    return {
        "asOfUtcSec": as_of_dto,
        "timestampUnit": "UTC_SECONDS",
        "universe": universe,
        "lookbackObs": lookback,
        "minConeObs": min_obs,
        "horizons": horizons_out,
        "governance": dict(CONTEXT_GOVERNANCE),
    }


def _clean_pos(val: Any) -> float:
    if val is None or isinstance(val, bool) or not math.isfinite(float(val)) or float(val) <= 0.0:
        return math.nan
    return float(val)


def oracle_vrp_alignment_dto(inp: dict[str, Any]) -> dict[str, Any]:
    raw_ts = inp.get("asOfUtcSec")
    ts_ok = is_valid_utc_sec(raw_ts)
    universe = str(inp["universe"])
    horizon = int(inp["horizonBars"])
    iv = _clean_pos(inp.get("impliedVolAnn"))
    tenor = _clean_pos(inp.get("impliedTenorTradingDays"))
    fv = _clean_pos(inp.get("forecastVolAnn"))

    if not ts_ok:
        return {
            "asOfUtcSec": None,
            "timestampUnit": "UTC_SECONDS",
            "universe": universe,
            "horizonBars": horizon,
            "status": "ABSTAIN",
            "impliedVolAnn": to_dto_nullable(iv),
            "impliedTenorTradingDays": to_dto_nullable(tenor),
            "forecastVolAnn": to_dto_nullable(fv),
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "tenorMismatchTradingDays": None,
            "reasonCodes": ["INVALID_TIMESTAMP_UTC_SEC"],
            "governance": dict(EXPERIMENTAL_GOVERNANCE),
        }

    if universe == "BYMA_LITE":
        return {
            "asOfUtcSec": int(raw_ts),
            "timestampUnit": "UTC_SECONDS",
            "universe": universe,
            "horizonBars": horizon,
            "status": "NOT_SUPPORTED",
            "impliedVolAnn": to_dto_nullable(iv),
            "impliedTenorTradingDays": to_dto_nullable(tenor),
            "forecastVolAnn": to_dto_nullable(fv),
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "tenorMismatchTradingDays": None,
            "reasonCodes": ["BYMA_LITE_NO_IV_SURFACE"],
            "governance": dict(EXPERIMENTAL_GOVERNANCE),
        }

    reasons: list[str] = []
    if not math.isfinite(iv):
        reasons.append("MISSING_IMPLIED_VOL")
    if not math.isfinite(fv):
        reasons.append("MISSING_FORECAST_VOL")
    if not math.isfinite(tenor):
        reasons.append("INVALID_IMPLIED_TENOR")

    if reasons:
        return {
            "asOfUtcSec": int(raw_ts),
            "timestampUnit": "UTC_SECONDS",
            "universe": universe,
            "horizonBars": horizon,
            "status": "ABSTAIN",
            "impliedVolAnn": to_dto_nullable(iv),
            "impliedTenorTradingDays": to_dto_nullable(tenor),
            "forecastVolAnn": to_dto_nullable(fv),
            "vrpVolSpread": None,
            "vrpVarianceSpread": None,
            "vrpRatio": None,
            "tenorMismatchTradingDays": None,
            "reasonCodes": reasons,
            "governance": dict(EXPERIMENTAL_GOVERNANCE),
        }

    vol_spread = iv - fv
    var_spread = iv * iv - fv * fv
    ratio = iv / fv
    mismatch = abs(tenor - float(horizon))
    degraded = mismatch > 5.0
    return {
        "asOfUtcSec": int(raw_ts),
        "timestampUnit": "UTC_SECONDS",
        "universe": universe,
        "horizonBars": horizon,
        "status": "DEGRADED" if degraded else "VALID",
        "impliedVolAnn": to_dto_nullable(iv),
        "impliedTenorTradingDays": to_dto_nullable(tenor),
        "forecastVolAnn": to_dto_nullable(fv),
        "vrpVolSpread": to_dto_nullable(vol_spread),
        "vrpVarianceSpread": to_dto_nullable(var_spread),
        "vrpRatio": to_dto_nullable(ratio),
        "tenorMismatchTradingDays": to_dto_nullable(mismatch),
        "reasonCodes": ["VRP_TENOR_MISMATCH_WARNING"] if degraded else ["OK"],
        "governance": dict(EXPERIMENTAL_GOVERNANCE),
    }


def _det_norm(seed: int, step: int) -> tuple[float, float]:
    """Generador determinista puro (LCG + Box-Muller) sin modulo random."""
    m_mod = 2_147_483_647
    s1 = ((seed * 48_271 + step * 69_621 + 12_345) % m_mod) or 1
    s2 = ((s1 * 48_271 + step * 19_457 + 54_321) % m_mod) or 2
    u1 = max(1e-9, min(1.0 - 1e-9, float(s1) / float(m_mod)))
    u2 = max(1e-9, min(1.0 - 1e-9, float(s2) / float(m_mod)))
    r = math.sqrt(-2.0 * math.log(u1))
    theta = 2.0 * math.pi * u2
    return r * math.cos(theta), r * math.sin(theta)


def _build_vol_series(
    n_bars: int,
    *,
    seed: int,
    vol_schedule_fn: Any,
    conversion_ratio: float | None = None,
    zero_vol_mod: tuple[int, ...] = (),
) -> list[dict[str, Any]]:
    bars: list[dict[str, Any]] = []
    px = 100.0
    for t in range(n_bars):
        ts = BASE_EPOCH_SEC + t * DAY_SECONDS
        if zero_vol_mod and (t % 9 in zero_vol_mod) and t not in (0, n_bars - 1):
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
        # Salto overnight + retorno intradiario
        r_on = 0.45 * sigma_d * z1
        r_oc = 0.85 * sigma_d * z2
        o_px = max(2.0, px * math.exp(r_on))
        c_px = max(2.0, o_px * math.exp(r_oc))
        wick_mult = 0.55 * sigma_d * (0.6 + 0.4 * abs(z1 + z2))
        hi_px = max(o_px, c_px) * math.exp(wick_mult)
        lo_px = min(o_px, c_px) * math.exp(-0.85 * wick_mult)
        vol = round(950_000.0 * (1.0 + 18.0 * sigma_d + 0.15 * abs(z1)), 2)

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
    # 1. Estimadores OHLC: saltos overnight, barras corruptas (high < low -> null), BYMA v=0 y ms rechazados
    us_jump_bars = _build_vol_series(
        32,
        seed=101,
        vol_schedule_fn=lambda t, _: 0.012 + 0.008 * math.sin(0.35 * t) ** 2,
    )

    corrupt_bars = [dict(b) for b in us_jump_bars[:28]]
    # Barra 5: high < low (corrupta)
    corrupt_bars[5]["high"] = round(float(corrupt_bars[5]["low"]) * 0.96, 6)
    # Barra 14: open fuera de [low, high]
    corrupt_bars[14]["open"] = round(float(corrupt_bars[14]["high"]) * 1.04, 6)

    byma_stale_bars = _build_vol_series(
        32,
        seed=202,
        vol_schedule_fn=lambda t, _: 0.018 + 0.005 * math.cos(0.25 * t) ** 2,
        zero_vol_mod=(2, 6),
    )

    ms_corrupt_bars = [dict(b) for b in us_jump_bars[:8]]
    ms_corrupt_bars[3]["timestampUtcSec"] = 1_704_412_800_000  # milisegundos (>= 1e11)

    estimator_cases = {
        "us_overnight_jumps": {
            "bars": us_jump_bars,
            "rollingWindow": 20,
            "expectedDailyVariances": oracle_daily_ohlc_variances_dto(us_jump_bars),
            "expectedRollingVolatilities": oracle_rolling_volatilities_dto(us_jump_bars, 20),
        },
        "corrupted_ohlc_bars": {
            "bars": corrupt_bars,
            "rollingWindow": 10,
            "expectedDailyVariances": oracle_daily_ohlc_variances_dto(corrupt_bars),
            "expectedRollingVolatilities": oracle_rolling_volatilities_dto(corrupt_bars, 10),
        },
        "byma_zero_volume_stale": {
            "bars": byma_stale_bars,
            "rollingWindow": 20,
            "expectedDailyVariances": oracle_daily_ohlc_variances_dto(byma_stale_bars),
            "expectedRollingVolatilities": oracle_rolling_volatilities_dto(byma_stale_bars, 20),
        },
        "millisecond_timestamp_rejected": {
            "bars": ms_corrupt_bars,
            "rollingWindow": 5,
            "expectedDailyVariances": oracle_daily_ohlc_variances_dto(ms_corrupt_bars),
            "expectedRollingVolatilities": oracle_rolling_volatilities_dto(ms_corrupt_bars, 5),
        },
    }

    # 2. Pronosticos Log-HAR-RV (H in {2, 5, 10, 15}, rolling 252, BYMA_LITE DEGRADED/ABSTAIN)
    us_clustered_310 = _build_vol_series(
        310,
        seed=303,
        vol_schedule_fn=lambda t, _: 0.009 + 0.016 * (0.5 + 0.5 * math.sin(0.09 * t)),
    )
    us_clustered_135 = us_clustered_310[:135]
    adr_clustered_140 = _build_vol_series(
        140,
        seed=404,
        vol_schedule_fn=lambda t, _: 0.014 + 0.014 * (0.5 + 0.5 * math.cos(0.11 * t)),
        conversion_ratio=10.0,
    )
    byma_95 = _build_vol_series(
        95,
        seed=505,
        vol_schedule_fn=lambda t, _: 0.021 + 0.009 * (0.5 + 0.5 * math.sin(0.12 * t)),
        zero_vol_mod=(3, 7),
    )

    har_configs_and_bars: list[tuple[str, list[dict[str, Any]], dict[str, Any]]] = [
        ("us_full_h2", us_clustered_135, {"universe": "US_FULL", "horizonBars": 2}),
        ("us_full_h5_rolling252", us_clustered_310, {"universe": "US_FULL", "horizonBars": 5}),
        ("us_index_h10", us_clustered_135, {"universe": "US_INDEX", "horizonBars": 10}),
        ("adr_dual_h15", adr_clustered_140, {"universe": "ADR_DUAL", "horizonBars": 15}),
        ("insufficient_fit_abstain", us_clustered_135[:70], {"universe": "US_FULL", "horizonBars": 15}),
        (
            "byma_lite_degraded",
            byma_95,
            {"universe": "BYMA_LITE", "horizonBars": 5, "bymaLiteGateStatus": "DEGRADED"},
        ),
        (
            "byma_lite_abstain",
            byma_95,
            {"universe": "BYMA_LITE", "horizonBars": 5, "bymaLiteGateStatus": "ABSTAIN"},
        ),
    ]

    har_forecast_cases: dict[str, Any] = {}
    for name, c_bars, cfg in har_configs_and_bars:
        series_dto = oracle_har_forecast_series_dto(c_bars, cfg)
        har_forecast_cases[name] = {
            "bars": c_bars,
            "config": cfg,
            "expected": series_dto[-1],
        }

    trunc_bars = us_clustered_310[:120]
    trunc_cfg = {"universe": "US_FULL", "horizonBars": 5}
    har_truncation_case = {
        "bars": trunc_bars,
        "config": trunc_cfg,
        "truncationIndices": [12, 22, 55, 85, 86, 102, 119],
        "expectedSeries": oracle_har_forecast_series_dto(trunc_bars, trunc_cfg),
    }

    # 3. Conos causales en los 6 horizontes {2, 5, 10, 15, 21, 60} cubriendo los 4 regimenes + INSUFFICIENT_HISTORY
    low_vol_bars = _build_vol_series(
        165,
        seed=601,
        vol_schedule_fn=lambda t, n: 0.024 - 0.018 * (float(t) / float(n - 1)),
    )
    normal_vol_bars = _build_vol_series(
        165,
        seed=602,
        vol_schedule_fn=lambda t, n: 0.008 + 0.020 * (0.50 if t >= n - 62 else float(t % 20) / 19.0),
    )
    elevated_vol_bars = _build_vol_series(
        165,
        seed=603,
        vol_schedule_fn=lambda t, n: 0.008 + 0.022 * (0.78 if t >= n - 62 else float(t % 25) / 24.0),
    )
    stress_vol_bars = _build_vol_series(
        165,
        seed=604,
        vol_schedule_fn=lambda t, n: 0.010 if t < n - 62 else 0.042,
    )
    short_cone_bars = us_clustered_135[:55]

    cone_cases = {
        "regime_low_vol": {
            "bars": low_vol_bars,
            "options": {"universe": "US_FULL"},
            "expected": oracle_volatility_cones_dto(low_vol_bars, {"universe": "US_FULL"}),
        },
        "regime_normal_vol": {
            "bars": normal_vol_bars,
            "options": {"universe": "US_INDEX"},
            "expected": oracle_volatility_cones_dto(normal_vol_bars, {"universe": "US_INDEX"}),
        },
        "regime_elevated_vol": {
            "bars": elevated_vol_bars,
            "options": {"universe": "ADR_DUAL"},
            "expected": oracle_volatility_cones_dto(elevated_vol_bars, {"universe": "ADR_DUAL"}),
        },
        "regime_stress_vol": {
            "bars": stress_vol_bars,
            "options": {"universe": "US_FULL"},
            "expected": oracle_volatility_cones_dto(stress_vol_bars, {"universe": "US_FULL"}),
        },
        "insufficient_history_lt_60": {
            "bars": short_cone_bars,
            "options": {"universe": "US_FULL"},
            "expected": oracle_volatility_cones_dto(short_cone_bars, {"universe": "US_FULL"}),
        },
        "byma_lite_degraded_cones": {
            "bars": _build_vol_series(
                145,
                seed=605,
                vol_schedule_fn=lambda t, _: 0.017 + 0.007 * (0.5 + 0.5 * math.sin(0.08 * t)),
                zero_vol_mod=(4,),
            ),
            "options": {"universe": "BYMA_LITE", "bymaLiteGateStatus": "DEGRADED"},
            "expected": None,  # rellenado abajo
        },
    }
    cone_cases["byma_lite_degraded_cones"]["expected"] = oracle_volatility_cones_dto(
        cone_cases["byma_lite_degraded_cones"]["bars"],
        cone_cases["byma_lite_degraded_cones"]["options"],
    )

    # 4. Alineacion VRP
    ref_ts = BASE_EPOCH_SEC + 150 * DAY_SECONDS
    vrp_inputs = {
        "valid_iv30_vs_h21": {
            "asOfUtcSec": ref_ts,
            "universe": "US_FULL",
            "horizonBars": 21,
            "impliedVolAnn": 0.245,
            "impliedTenorTradingDays": 21,
            "forecastVolAnn": 0.192,
        },
        "valid_iv20_vs_h15": {
            "asOfUtcSec": ref_ts,
            "universe": "US_INDEX",
            "horizonBars": 15,
            "impliedVolAnn": 0.178,
            "impliedTenorTradingDays": 20,
            "forecastVolAnn": 0.204,
        },
        "degraded_iv30_vs_h2": {
            "asOfUtcSec": ref_ts,
            "universe": "ADR_DUAL",
            "horizonBars": 2,
            "impliedVolAnn": 0.415,
            "impliedTenorTradingDays": 21,
            "forecastVolAnn": 0.342,
        },
        "degraded_iv30_vs_h15": {
            "asOfUtcSec": ref_ts,
            "universe": "US_FULL",
            "horizonBars": 15,
            "impliedVolAnn": 0.265,
            "impliedTenorTradingDays": 21,
            "forecastVolAnn": 0.210,
        },
        "not_supported_byma_lite": {
            "asOfUtcSec": ref_ts,
            "universe": "BYMA_LITE",
            "horizonBars": 15,
            "impliedVolAnn": 0.520,
            "impliedTenorTradingDays": 21,
            "forecastVolAnn": 0.460,
        },
        "abstain_missing_implied_vol": {
            "asOfUtcSec": ref_ts,
            "universe": "US_FULL",
            "horizonBars": 10,
            "impliedVolAnn": None,
            "impliedTenorTradingDays": 10,
            "forecastVolAnn": 0.215,
        },
        "abstain_missing_forecast_vol": {
            "asOfUtcSec": ref_ts,
            "universe": "US_FULL",
            "horizonBars": 10,
            "impliedVolAnn": 0.235,
            "impliedTenorTradingDays": 10,
            "forecastVolAnn": None,
        },
    }
    vrp_cases = {
        name: {"input": v_inp, "expected": oracle_vrp_alignment_dto(v_inp)}
        for name, v_inp in vrp_inputs.items()
    }

    return {
        "estimatorCases": estimator_cases,
        "harForecastCases": har_forecast_cases,
        "harTruncationCase": har_truncation_case,
        "coneCases": cone_cases,
        "vrpCases": vrp_cases,
    }


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate F3-4 DR-1 Volatility, Log-HAR-RV, Cones & VRP reference fixture."
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Optional output path (defaults to fixtures/dr1_volatility_vrp_reference.json).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = _parse_args(argv)
    repo_root = Path(__file__).resolve().parent.parent
    fixture_path = (
        args.out
        if args.out is not None
        else (repo_root / "fixtures" / "dr1_volatility_vrp_reference.json")
    )

    payload = generate_fixture_payload()
    canonical_payload = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
    payload_sha256 = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()

    document = {
        "schemaVersion": "dr1-volatility-vrp-reference-v1",
        "generator": "tools/gen_dr1_volatility_vrp_fixture.py",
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
        f"(estimators={len(payload['estimatorCases'])}, "
        f"har={len(payload['harForecastCases'])}, "
        f"cones={len(payload['coneCases'])}, "
        f"vrp={len(payload['vrpCases'])}, "
        f"sha256={payload_sha256[:16]}...)"
    )


if __name__ == "__main__":
    main()
