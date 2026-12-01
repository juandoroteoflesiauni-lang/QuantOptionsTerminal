#!/usr/bin/env python3
"""
Pieza F3-1 — Oraculo independiente en Python 3 stdlib para el Motor Direccional Swing Causal (DR-3):
  - Etiquetado causal de horizonte (2, 5, 10, 15 sesiones) en modos CLOSE_TO_CLOSE y NEXT_OPEN
    con triple barrera secuencial y resolveIndex exacto.
  - Estimador causal de volatilidad diaria: desvio muestral 20d en US_FULL/ADR_DUAL y
    sigmaTimeScaled sobre hasta 60 ruedas en BYMA_LITE (insesgado ante dias con volumen 0).
  - Cinco componentes ortogonales normalizados causalmente en [-3, +3] via 3 * tanh(x / scale).
  - Cobertura aplicable, cotas deterministas de Manski en bps, compuertas de friccion y gobernanza Nivel 3.

Restricciones estrictas:
  - Solo libreria estandar de Python (`argparse`, `hashlib`, `json`, `math`, `pathlib`, `statistics`, `typing`).
  - Cero red, cero reloj del sistema, cero invocacion de codigo TypeScript.
  - Serializacion determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
import statistics
from typing import Any

VALID_HORIZONS = (2, 5, 10, 15)
MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800
BASE_EPOCH_SEC = 1_735_776_000  # 2025-01-02T00:00:00Z fijo determinista
SECONDS_PER_DAY = 86_400

GOVERNANCE_META = {
    "regimeTag": "EXPERIMENT_ONLY",
    "executionAuthorized": False,
    "validationStage": "UNVALIDATED_CORE",
}

WEIGHTS = {
    "trendMomentum": 0.35,
    "stretchReversion": 0.15,
    "relativeStrength": 0.20,
    "volumeParticipation": 0.15,
    "bimonetaryBasisPenalty": 0.15,
}


def dto_num(val: float | None) -> float | None:
    if val is None or not math.isfinite(val):
        return None
    return 0.0 if val == 0.0 else float(val)


def dedupe_str(items: list[str]) -> list[str]:
    out: list[str] = []
    for item in items:
        if item not in out:
            out.append(item)
    return out


def is_valid_utc_sec(ts: Any) -> bool:
    return isinstance(ts, int) and not isinstance(ts, bool) and 0 < ts <= MAX_PLAUSIBLE_UTC_SEC


def is_valid_ohlc(bar: dict[str, Any]) -> bool:
    for key in ("open", "high", "low", "close"):
        v = bar.get(key)
        if v is None or isinstance(v, bool) or not math.isfinite(float(v)) or float(v) <= 0.0:
            return False
    o, h, l, c = float(bar["open"]), float(bar["high"]), float(bar["low"]), float(bar["close"])
    return h >= max(o, c) and l <= min(o, c)


def is_valid_non_missing_bar(bar: dict[str, Any]) -> bool:
    if bar.get("isMissingBar") is True:
        return False
    if not is_valid_utc_sec(bar.get("timestampUtcSec")):
        return False
    if not is_valid_ohlc(bar):
        return False
    vol = bar.get("volume")
    return vol is not None and not isinstance(vol, bool) and math.isfinite(float(vol)) and float(vol) >= 0.0


def oracle_time_scaled_vol_daily(window_bars: list[dict[str, Any]]) -> float:
    official: list[dict[str, Any]] = []
    for i, b in enumerate(window_bars):
        if not is_valid_utc_sec(b.get("timestampUtcSec")):
            return math.nan
        if i > 0 and b["timestampUtcSec"] <= window_bars[i - 1]["timestampUtcSec"]:
            return math.nan
        is_off = True if b.get("isOfficialTradingDay") is None else bool(b["isOfficialTradingDay"])
        is_miss = b.get("isMissingBar") is True
        if is_off:
            if not is_miss:
                if not is_valid_ohlc(b):
                    return math.nan
                vol = b.get("volume")
                if vol is None or isinstance(vol, bool) or not math.isfinite(float(vol)) or float(vol) < 0.0:
                    return math.nan
                nv_raw = b.get("notionalVolumeArs")
                if nv_raw is not None:
                    if isinstance(nv_raw, bool) or not math.isfinite(float(nv_raw)) or float(nv_raw) < 0.0:
                        return math.nan
                    nv = float(nv_raw)
                else:
                    nv = 0.0 if float(vol) == 0.0 else float(vol) * float(b["close"])
            else:
                nv = 0.0
            official.append({"bar": b, "isMissing": is_miss, "notionalArs": nv})

    traded: list[tuple[int, float]] = []
    for session_idx, item in enumerate(official):
        if item["isMissing"] or item["notionalArs"] == 0.0:
            continue
        close_px = float(item["bar"]["close"])
        if not math.isfinite(close_px) or close_px <= 0.0:
            return math.nan
        traded.append((session_idx, close_px))

    m = len(traded) - 1
    if m < 10:
        return math.nan

    rets: list[float] = []
    dts: list[int] = []
    for k in range(1, len(traded)):
        dt_sessions = traded[k][0] - traded[k - 1][0]
        if dt_sessions < 1:
            return math.nan
        r = math.log(traded[k][1] / traded[k - 1][1])
        rets.append(r)
        dts.append(dt_sessions)

    sum_dt = sum(dts)
    if sum_dt <= 0:
        return math.nan

    mu_hat = math.fsum(rets) / float(sum_dt)
    weighted_sq = math.fsum(((r - mu_hat * dt_k) ** 2) / float(dt_k) for r, dt_k in zip(rets, dts))
    var_daily = weighted_sq / float(m - 1)
    if not math.isfinite(var_daily) or var_daily <= 0.0:
        return math.nan
    return math.sqrt(var_daily)


def oracle_causal_vol_daily(bars: list[dict[str, Any]], end_idx: int, universe: str) -> float:
    if end_idx < 20 or end_idx >= len(bars):
        return math.nan
    if universe == "BYMA_LITE":
        win_start = max(0, end_idx - 59)
        return oracle_time_scaled_vol_daily(bars[win_start : end_idx + 1])

    sub = bars[end_idx - 20 : end_idx + 1]
    for i, b in enumerate(sub):
        if not is_valid_non_missing_bar(b):
            return math.nan
        if i > 0 and b["timestampUtcSec"] <= sub[i - 1]["timestampUtcSec"]:
            return math.nan

    log_rets = [math.log(float(sub[k]["close"]) / float(sub[k - 1]["close"])) for k in range(1, 21)]
    sd = statistics.stdev(log_rets)
    return sd if (math.isfinite(sd) and sd > 0.0) else math.nan


def oracle_causal_ema_series(bars: list[dict[str, Any]], period: int) -> list[float]:
    n = len(bars)
    out = [math.nan] * n
    if n < period or period < 1:
        return out

    seed_closes: list[float] = []
    for i in range(period):
        b = bars[i]
        if b.get("isMissingBar") is True or not is_valid_ohlc(b):
            return out
        seed_closes.append(float(b["close"]))

    prev = math.fsum(seed_closes) / float(period)
    out[period - 1] = prev
    alpha = 2.0 / float(period + 1)
    for i in range(period, n):
        b = bars[i]
        if b.get("isMissingBar") is True or not is_valid_ohlc(b) or not math.isfinite(prev):
            prev = math.nan
            out[i] = math.nan
        else:
            prev = alpha * float(b["close"]) + (1.0 - alpha) * prev
            out[i] = prev
    return out


def oracle_labels(
    bars: list[dict[str, Any]],
    horizon_bars: int,
    *,
    universe: str = "US_FULL",
    entry_mode: str = "CLOSE_TO_CLOSE",
    round_trip_cost_bps: float = 0.0,
    upper_mult: float = 1.5,
    lower_mult: float = 1.5,
    enable_triple_barrier: bool = True,
) -> list[dict[str, Any]]:
    assert horizon_bars in VALID_HORIZONS
    for i, b in enumerate(bars):
        assert is_valid_utc_sec(b["timestampUtcSec"])
        if i > 0:
            assert b["timestampUtcSec"] > bars[i - 1]["timestampUtcSec"]

    valid_cost = math.isfinite(round_trip_cost_bps) and round_trip_cost_bps >= 0.0
    valid_mults = math.isfinite(upper_mult) and upper_mult > 0.0 and math.isfinite(lower_mult) and lower_mult > 0.0
    sqrt_h = math.sqrt(float(horizon_bars))
    results: list[dict[str, Any]] = []

    for t in range(len(bars) - horizon_bars):
        vol_t = oracle_causal_vol_daily(bars, t, universe)
        if entry_mode == "CLOSE_TO_CLOSE":
            entry_px = float(bars[t]["close"]) if is_valid_non_missing_bar(bars[t]) else math.nan
        else:
            entry_px = float(bars[t + 1]["open"]) if is_valid_non_missing_bar(bars[t + 1]) else math.nan

        resolve_idx = t + horizon_bars
        tb_outcome = 0
        corrupted = False

        if enable_triple_barrier and valid_mults and math.isfinite(entry_px) and entry_px > 0.0 and math.isfinite(vol_t) and vol_t > 0.0:
            up_bar = upper_mult * vol_t * sqrt_h
            dn_bar = lower_mult * vol_t * sqrt_h
            for k in range(t + 1, t + horizon_bars + 1):
                sb = bars[k]
                if sb.get("isMissingBar") is True:
                    continue
                if not is_valid_ohlc(sb) or sb.get("volume") is None or float(sb["volume"]) < 0.0 or not math.isfinite(float(sb["volume"])):
                    corrupted = True
                    resolve_idx = k
                    tb_outcome = 0
                    break
                up_r = math.log(float(sb["high"]) / entry_px)
                dn_r = math.log(float(sb["low"]) / entry_px)
                hit_u = up_r >= up_bar
                hit_d = dn_r <= -dn_bar
                if hit_u and not hit_d:
                    resolve_idx = k
                    tb_outcome = 1
                    break
                if hit_d and not hit_u:
                    resolve_idx = k
                    tb_outcome = -1
                    break
                if hit_u and hit_d:
                    cl_r = math.log(float(sb["close"]) / entry_px)
                    resolve_idx = k
                    tb_outcome = 1 if cl_r >= up_bar else (-1 if cl_r <= -dn_bar else 0)
                    break
        else:
            for k in range(t + 1, t + horizon_bars + 1):
                sb = bars[k]
                if sb.get("isMissingBar") is True:
                    continue
                if not is_valid_ohlc(sb) or sb.get("volume") is None or float(sb["volume"]) < 0.0 or not math.isfinite(float(sb["volume"])):
                    corrupted = True
                    break

        res_bar = bars[resolve_idx]
        exit_px = float(res_bar["close"]) if (not corrupted and is_valid_non_missing_bar(res_bar)) else math.nan
        ok_px = (not corrupted) and ((not enable_triple_barrier) or valid_mults) and math.isfinite(entry_px) and entry_px > 0.0 and math.isfinite(exit_px) and exit_px > 0.0

        gross_log = math.log(exit_px / entry_px) if ok_px else math.nan
        gross_bps = ((exit_px - entry_px) / entry_px) * 10_000.0 if ok_px else math.nan
        net_bps = (gross_bps - round_trip_cost_bps) if (ok_px and valid_cost) else math.nan
        vol_scaled = (gross_log / (vol_t * sqrt_h)) if (ok_px and math.isfinite(vol_t) and vol_t > 0.0) else math.nan

        results.append(
            {
                "entryIndex": t,
                "resolveIndex": resolve_idx,
                "entryUtcSec": dto_num(float(bars[t]["timestampUtcSec"])),
                "resolveUtcSec": dto_num(float(res_bar["timestampUtcSec"])),
                "horizonBars": horizon_bars,
                "grossLogReturn": dto_num(gross_log),
                "grossSimpleReturnBps": dto_num(gross_bps),
                "netReturnAfterCostBps": dto_num(net_bps),
                "realizedVolEntry": dto_num(vol_t),
                "volScaledReturn": dto_num(vol_scaled),
                "tripleBarrierOutcome": tb_outcome if ok_px else 0,
            }
        )
    return results


def empty_components_dto() -> dict[str, None]:
    return {
        "trendMomentumZ": None,
        "stretchReversionZ": None,
        "relativeStrengthZ": None,
        "volumeParticipationZ": None,
        "bimonetaryBasisPenaltyZ": None,
    }


def build_abstain_dto(
    *,
    as_of_sec: float | None,
    symbol: str,
    universe: str,
    horizon_bars: int,
    cost_bps: float | None,
    vol_daily: float | None,
    components: dict[str, float | None],
    app_count: int,
    obs_count: int,
    app_cov: float | None,
    reasons: list[str],
) -> dict[str, Any]:
    return {
        "asOfUtcSec": int(as_of_sec) if (as_of_sec is not None and math.isfinite(as_of_sec)) else None,
        "timestampUnit": "UTC_SECONDS",
        "symbol": symbol,
        "universe": universe,
        "horizonBars": horizon_bars,
        "status": "ABSTAIN",
        "side": 0,
        "rawCompositeScore": None,
        "probabilityUp": None,
        "probabilityDown": None,
        "expectedGrossEdgeBps": None,
        "expectedNetEdgeBps": None,
        "confidence01": None,
        "applicableComponentsCount": app_count,
        "observedComponentsCount": obs_count,
        "applicableCoverage": dto_num(app_cov),
        "manskiEdgeBoundsBps": [None, None],
        "components": components,
        "roundTripCostBps": dto_num(cost_bps),
        "volDailyEntry": dto_num(vol_daily),
        "reasonCodes": dedupe_str(reasons),
        "governance": dict(GOVERNANCE_META),
    }


def oracle_signal_series(bars: list[dict[str, Any]], config: dict[str, Any]) -> list[dict[str, Any]]:
    n = len(bars)
    if n == 0:
        return []

    symbol = str(config["symbol"])
    universe = str(config["universe"])
    horizon_bars = int(config["horizonBars"])
    edge_scale = float(config.get("edgeScaleFactor", 0.25))
    degraded_mult = float(config.get("degradedCostMultiplier", 1.5))
    app_count = 5 if universe == "ADR_DUAL" else 4

    ema10 = oracle_causal_ema_series(bars, 10)
    ema20 = oracle_causal_ema_series(bars, 20)
    ema30 = oracle_causal_ema_series(bars, 30)

    prefix_ts_err = False
    prefix_bar_err = False
    series_out: list[dict[str, Any]] = []

    for idx in range(n):
        b = bars[idx]
        if not is_valid_utc_sec(b.get("timestampUtcSec")):
            prefix_ts_err = True
        elif idx > 0 and b["timestampUtcSec"] <= bars[idx - 1]["timestampUtcSec"]:
            prefix_ts_err = True

        if b.get("isMissingBar") is not True:
            vol_v = b.get("volume")
            if not is_valid_ohlc(b) or vol_v is None or isinstance(vol_v, bool) or not math.isfinite(float(vol_v)) or float(vol_v) < 0.0:
                prefix_bar_err = True

        as_of = float(b["timestampUtcSec"]) if is_valid_utc_sec(b.get("timestampUtcSec")) else None
        ctx_list = config.get("externalContextByBar")
        ctx = ctx_list[idx] if ctx_list is not None else config["externalContext"]

        cost_raw = ctx.get("roundTripCostBps")
        cost_ok = cost_raw is not None and not isinstance(cost_raw, bool) and math.isfinite(float(cost_raw)) and float(cost_raw) >= 0.0
        cfg_ok = (
            horizon_bars in VALID_HORIZONS
            and cost_ok
            and math.isfinite(edge_scale)
            and edge_scale > 0.0
            and math.isfinite(degraded_mult)
            and degraded_mult >= 1.0
        )

        if not cfg_ok:
            series_out.append(
                build_abstain_dto(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=float(cost_raw) if cost_ok else None,
                    vol_daily=None,
                    components=empty_components_dto(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=None,
                    reasons=["INVALID_COST_CONFIG"],
                )
            )
            continue

        cost_bps = float(cost_raw)

        if universe == "BYMA_LITE" and ctx.get("bymaLiteGateStatus") == "ABSTAIN":
            series_out.append(
                build_abstain_dto(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=None,
                    components=empty_components_dto(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=None,
                    reasons=["ILLIQUID_BYMA_LITE_BLOCKED"],
                )
            )
            continue

        if prefix_ts_err:
            series_out.append(
                build_abstain_dto(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=None,
                    components=empty_components_dto(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=None,
                    reasons=["NON_MONOTONIC_TIMESTAMPS"],
                )
            )
            continue

        if prefix_bar_err or not is_valid_non_missing_bar(b):
            series_out.append(
                build_abstain_dto(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=None,
                    components=empty_components_dto(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=None,
                    reasons=["INVALID_BAR_INPUT"],
                )
            )
            continue

        if idx + 1 < 31:
            series_out.append(
                build_abstain_dto(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=None,
                    components=empty_components_dto(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=None,
                    reasons=["INSUFFICIENT_BAR_HISTORY"],
                )
            )
            continue

        vol_t = oracle_causal_vol_daily(bars, idx, universe)
        if not math.isfinite(vol_t) or vol_t <= 0.0:
            series_out.append(
                build_abstain_dto(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=None,
                    components=empty_components_dto(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=None,
                    reasons=["VOLATILITY_UNAVAILABLE"],
                )
            )
            continue

        reasons: list[str] = []
        b_prev20 = bars[idx - 20]

        # 1) trendMomentumZ
        trend_z = math.nan
        if (
            is_valid_non_missing_bar(b_prev20)
            and math.isfinite(ema10[idx])
            and ema10[idx] > 0.0
            and math.isfinite(ema10[idx - 1])
            and ema10[idx - 1] > 0.0
            and math.isfinite(ema30[idx])
            and ema30[idx] > 0.0
            and math.isfinite(ema30[idx - 1])
            and ema30[idx - 1] > 0.0
        ):
            m20 = math.log(float(b["close"]) / float(b_prev20["close"])) / (vol_t * math.sqrt(20.0))
            s_ema = math.log(ema10[idx] / ema30[idx]) / (vol_t * math.sqrt(10.0))
            d_ema = 0.5 * (math.log(ema10[idx] / ema10[idx - 1]) / vol_t) + 0.5 * (
                math.log(ema30[idx] / ema30[idx - 1]) / vol_t
            )
            x_trend = 0.60 * m20 + 0.25 * s_ema + 0.15 * d_ema
            trend_z = 3.0 * math.tanh(x_trend / 1.5)

        # 2) stretchReversionZ
        stretch_z = math.nan
        if math.isfinite(ema20[idx]) and ema20[idx] > 0.0:
            dist_sig = math.log(float(b["close"]) / ema20[idx]) / vol_t
            if abs(dist_sig) <= 1.5:
                stretch_z = 0.0
            else:
                sgn = 1.0 if dist_sig > 0.0 else -1.0
                x_stretch = -sgn * (abs(dist_sig) - 1.5)
                stretch_z = 3.0 * math.tanh(x_stretch / 2.0)
                reasons.append("STRETCH_CLIMAX_DAMPENING")

        # 3) relativeStrengthZ
        rs_z = math.nan
        bc_now = b.get("benchmarkClose")
        bc_prev20 = b_prev20.get("benchmarkClose")
        if (
            is_valid_non_missing_bar(b_prev20)
            and bc_now is not None
            and bc_prev20 is not None
            and math.isfinite(float(bc_now))
            and float(bc_now) > 0.0
            and math.isfinite(float(bc_prev20))
            and float(bc_prev20) > 0.0
        ):
            r_a = math.log(float(b["close"]) / float(b_prev20["close"]))
            r_b = math.log(float(bc_now) / float(bc_prev20))
            x_rs = (r_a - r_b) / (vol_t * math.sqrt(20.0))
            rs_z = 3.0 * math.tanh(x_rs / 1.5)
        else:
            reasons.append("BENCHMARK_MISSING")

        # 4) volumeParticipationZ
        vol_z = math.nan
        max_lb = 5 if universe == "BYMA_LITE" else 1
        prev_close = math.nan
        for j in range(idx - 1, max(-1, idx - 1 - max_lb), -1):
            if j >= 0 and is_valid_non_missing_bar(bars[j]):
                prev_close = float(bars[j]["close"])
                break

        if float(b["volume"]) > 0.0 and math.isfinite(prev_close) and prev_close > 0.0:
            prior_vols = [
                float(bars[j]["volume"])
                for j in range(idx - 20, idx)
                if is_valid_non_missing_bar(bars[j])
            ]
            if len(prior_vols) >= 10:
                med_vol = float(statistics.median(prior_vols))
                if math.isfinite(med_vol) and med_vol > 0.0:
                    r1 = math.log(float(b["close"]) / prev_close)
                    dir_sgn = 1.0 if r1 > 0.0 else (-1.0 if r1 < 0.0 else 0.0)
                    if dir_sgn == 0.0:
                        vol_z = 0.0
                    else:
                        x_vol = dir_sgn * math.log(float(b["volume"]) / med_vol)
                        vol_z = 3.0 * math.tanh(x_vol / 1.0)
                else:
                    reasons.append("VOLUME_PARTICIPATION_UNAVAILABLE")
            else:
                reasons.append("VOLUME_PARTICIPATION_UNAVAILABLE")
        else:
            reasons.append("VOLUME_PARTICIPATION_UNAVAILABLE")

        base_w_sum = 0.0
        for val_c, w_c in (
            (trend_z, WEIGHTS["trendMomentum"]),
            (stretch_z, WEIGHTS["stretchReversion"]),
            (rs_z, WEIGHTS["relativeStrength"]),
            (vol_z, WEIGHTS["volumeParticipation"]),
        ):
            if math.isfinite(val_c):
                base_w_sum += w_c * val_c

        # 5) bimonetaryBasisPenaltyZ
        basis_z = math.nan
        is_outlier = universe == "ADR_DUAL" and (ctx.get("cclTargetIsOutlier") is True)
        if universe == "ADR_DUAL":
            basis_bps = ctx.get("cclLogBasisBps")
            if basis_bps is None or isinstance(basis_bps, bool) or not math.isfinite(float(basis_bps)):
                reasons.append("BIMONETARY_BASIS_MISSING")
            else:
                abs_b = abs(float(basis_bps))
                excess_u = max(0.0, abs_b - 75.0) / 100.0 + (1.5 if is_outlier else 0.0)
                if is_outlier:
                    reasons.append("CCL_TARGET_OUTLIER_PENALTY")
                if abs_b > 75.0:
                    reasons.append("EXTREME_BIMONETARY_BASIS_PENALTY")
                if excess_u <= 0.0 or base_w_sum == 0.0:
                    basis_z = 0.0
                else:
                    raw_pen = 3.0 * math.tanh(excess_u / 1.5)
                    max_no_flip = min(3.0, abs(base_w_sum) / WEIGHTS["bimonetaryBasisPenalty"])
                    pen_mag = min(raw_pen, max_no_flip)
                    b_sgn = 1.0 if base_w_sum > 0.0 else -1.0
                    basis_z = -b_sgn * pen_mag

        comps_dto = {
            "trendMomentumZ": dto_num(trend_z),
            "stretchReversionZ": dto_num(stretch_z),
            "relativeStrengthZ": dto_num(rs_z),
            "volumeParticipationZ": dto_num(vol_z),
            "bimonetaryBasisPenaltyZ": dto_num(basis_z),
        }

        entries = [
            (trend_z, WEIGHTS["trendMomentum"]),
            (stretch_z, WEIGHTS["stretchReversion"]),
            (rs_z, WEIGHTS["relativeStrength"]),
            (vol_z, WEIGHTS["volumeParticipation"]),
        ]
        if universe == "ADR_DUAL":
            entries.append((basis_z, WEIGHTS["bimonetaryBasisPenalty"]))

        obs_cnt = sum(1 for v, _ in entries if math.isfinite(v))
        obs_w = math.fsum(w for v, w in entries if math.isfinite(v))
        tot_w = math.fsum(w for _, w in entries)
        w_score_sum = math.fsum(w * v for v, w in entries if math.isfinite(v))
        app_cov = float(obs_cnt) / float(app_count)

        if obs_cnt == 0 or obs_w <= 0.0 or app_cov < 0.5:
            reasons.append("LOW_APPLICABLE_COVERAGE")
            series_out.append(
                build_abstain_dto(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=vol_t,
                    components=comps_dto,
                    app_count=app_count,
                    obs_count=obs_cnt,
                    app_cov=app_cov,
                    reasons=reasons,
                )
            )
            continue

        raw_score = w_score_sum / obs_w
        p_up = 1.0 / (1.0 + math.exp(-raw_score))
        p_dn = 1.0 - p_up
        h_vol_bps = vol_t * math.sqrt(float(horizon_bars)) * 10_000.0
        gross_scale_bps = h_vol_bps * edge_scale
        gross_edge = (2.0 * p_up - 1.0) * gross_scale_bps
        net_edge = abs(gross_edge) - cost_bps
        conf01 = abs(2.0 * p_up - 1.0) * app_cov

        miss_w = max(0.0, tot_w - obs_w)
        s_min = (w_score_sum - 3.0 * miss_w) / tot_w
        s_max = (w_score_sum + 3.0 * miss_w) / tot_w
        g_min = (2.0 / (1.0 + math.exp(-s_min)) - 1.0) * gross_scale_bps
        g_max = (2.0 / (1.0 + math.exp(-s_max)) - 1.0) * gross_scale_bps
        if raw_score >= 0.0:
            manski_bounds = [dto_num(g_min - cost_bps), dto_num(g_max - cost_bps)]
        else:
            manski_bounds = [dto_num(-g_max - cost_bps), dto_num(-g_min - cost_bps)]

        is_byma_deg = universe == "BYMA_LITE" and ctx.get("bymaLiteGateStatus") == "DEGRADED"
        is_partial = obs_cnt < app_count
        if is_byma_deg:
            reasons.append("BYMA_LITE_GATE_DEGRADED")
        if is_partial:
            reasons.append("PARTIAL_APPLICABLE_COVERAGE")

        status = "DEGRADED" if (is_byma_deg or is_outlier or is_partial) else "VALID"
        req_gross = cost_bps * degraded_mult if is_byma_deg else cost_bps

        if abs(gross_edge) <= cost_bps:
            side = 0
            reasons.append("EDGE_BELOW_ROUND_TRIP_COST")
        elif is_byma_deg and abs(gross_edge) <= req_gross:
            side = 0
            reasons.append("DEGRADED_FRICTION_BUFFER_APPLIED")
            reasons.append("EDGE_BELOW_ROUND_TRIP_COST")
        else:
            side = 1 if gross_edge > 0.0 else -1

        if not reasons:
            reasons.append("OK")

        series_out.append(
            {
                "asOfUtcSec": int(as_of) if as_of is not None else None,
                "timestampUnit": "UTC_SECONDS",
                "symbol": symbol,
                "universe": universe,
                "horizonBars": horizon_bars,
                "status": status,
                "side": side,
                "rawCompositeScore": dto_num(raw_score),
                "probabilityUp": dto_num(p_up),
                "probabilityDown": dto_num(p_dn),
                "expectedGrossEdgeBps": dto_num(gross_edge),
                "expectedNetEdgeBps": dto_num(net_edge),
                "confidence01": dto_num(conf01),
                "applicableComponentsCount": app_count,
                "observedComponentsCount": obs_cnt,
                "applicableCoverage": dto_num(app_cov),
                "manskiEdgeBoundsBps": manski_bounds,
                "components": comps_dto,
                "roundTripCostBps": dto_num(cost_bps),
                "volDailyEntry": dto_num(vol_t),
                "reasonCodes": dedupe_str(reasons),
                "governance": dict(GOVERNANCE_META),
            }
        )

    return series_out


def make_bar(
    day_idx: int,
    close_px: float,
    prev_close: float,
    volume: float,
    *,
    bench_close: float | None = None,
    spread_pct: float = 0.012,
    ccl_rate: float | None = None,
    notional_ars: float | None = None,
    is_official: bool = True,
    is_missing: bool = False,
    conversion_ratio: float | None = None,
) -> dict[str, Any]:
    ts = BASE_EPOCH_SEC + day_idx * SECONDS_PER_DAY
    c_clean = round(close_px, 6)
    prev_clean = round(prev_close, 6)
    if volume == 0.0 and c_clean == prev_clean:
        open_px = c_clean
        high_px = c_clean
        low_px = c_clean
    else:
        open_px = round(0.5 * (prev_clean + c_clean), 6)
        hi_base = max(open_px, c_clean)
        lo_base = min(open_px, c_clean)
        high_px = round(hi_base * (1.0 + spread_pct), 6)
        low_px = round(lo_base * (1.0 - spread_pct), 6)

    out: dict[str, Any] = {
        "timestampUtcSec": ts,
        "open": open_px,
        "high": high_px,
        "low": low_px,
        "close": c_clean,
        "volume": float(volume),
    }
    if bench_close is not None:
        out["benchmarkClose"] = round(bench_close, 6)
    if ccl_rate is not None:
        out["cclRate"] = round(ccl_rate, 4)
    if notional_ars is not None:
        out["notionalVolumeArs"] = round(notional_ars, 2)
    if not is_official:
        out["isOfficialTradingDay"] = False
    if is_missing:
        out["isMissingBar"] = True
    if conversion_ratio is not None:
        out["conversionRatio"] = conversion_ratio
    return out


def build_uptrend_bars(count: int = 45, *, include_benchmark: bool = True) -> list[dict[str, Any]]:
    """Tendencia alcista limpia en US_FULL (vol diaria ~1.8 %, sin sobreextension > 1.5 sigma sobre EMA20)."""
    bars: list[dict[str, Any]] = []
    px = 100.0
    bench = 500.0
    for i in range(count):
        prev_px = px
        if i == count - 1:
            # Cierre alcista saludable cerca de EMA20 (|distSigma| <= 1.5 -> stretchReversionZ == 0)
            ret = 0.011
            vol = 1_950_000.0
        elif i == count - 2:
            ret = -0.019
            vol = 980_000.0
        else:
            cyc = 0.021 * math.sin(1.35 * i) + 0.009 * math.cos(2.1 * i)
            ret = 0.0042 + cyc
            vol = 1_200_000.0 * (1.0 + 0.18 * math.sin(1.3 * i))
        px = round(px * math.exp(ret), 6)
        bench = round(bench * math.exp(0.0008 + 0.0040 * math.sin(0.9 * i)), 6)
        bars.append(
            make_bar(
                i,
                px,
                prev_px,
                round(vol, 2),
                bench_close=bench if include_benchmark else None,
            )
        )
    return bars


def build_bearish_stretch_bars(count: int = 45) -> list[dict[str, Any]]:
    """Serie bajista con climax/estiramiento pronunciado (> 1.5 sigma bajo EMA20)."""
    bars: list[dict[str, Any]] = []
    px = 140.0
    bench = 500.0
    for i in range(count):
        prev_px = px
        if i < count - 2:
            ret = -0.0055 + 0.014 * math.sin(1.25 * i)
            vol = 1_400_000.0 * (1.0 + 0.15 * math.cos(0.9 * i))
        else:
            # Caida abrupta con alto volumen -> tendencia bajista fuerte + estiramiento > 1.5 sigma bajo EMA20
            ret = -0.036
            vol = 2_900_000.0
        px = round(px * math.exp(ret), 6)
        bench = round(bench * math.exp(0.0012 + 0.003 * math.cos(0.6 * i)), 6)
        bars.append(make_bar(i, px, prev_px, round(vol, 2), bench_close=bench))
    return bars


def build_byma_lite_bars(count: int = 60, *, zero_vol_30pct: bool = False) -> list[dict[str, Any]]:
    """Serie BYMA_LITE con volatilidad diaria ~2.8 % y opcion de 30 % exacto (18/60) de ruedas sin volumen."""
    bars: list[dict[str, Any]] = []
    px = 2_500.0
    bench = 1_800_000.0
    ccl = 1_180.0
    zero_indices = {
        2, 5, 8, 11, 14, 17, 21, 24, 27, 31, 34, 37, 40, 43, 46, 49, 53, 56
    } if zero_vol_30pct else set()

    for i in range(count):
        prev_px = px
        bench = round(bench * math.exp(0.0012 + 0.005 * math.sin(0.8 * i)), 6)
        ccl = round(ccl * math.exp(0.0005 * math.cos(0.5 * i)), 4)
        if i in zero_indices:
            bars.append(
                make_bar(
                    i,
                    prev_px,
                    prev_px,
                    0.0,
                    bench_close=bench,
                    ccl_rate=ccl,
                    notional_ars=0.0,
                )
            )
        else:
            if i == count - 1:
                ret = 0.018
                vol = 155_000.0
            elif i == count - 2:
                ret = -0.022
                vol = 70_000.0
            else:
                ret = 0.0068 + 0.031 * math.sin(1.3 * i)
                vol = 85_000.0 * (1.0 + 0.22 * math.cos(1.2 * i))
            px = round(px * math.exp(ret), 6)
            notional = round(vol, 2) * px
            bars.append(
                make_bar(
                    i,
                    px,
                    prev_px,
                    round(vol, 2),
                    bench_close=bench,
                    ccl_rate=ccl,
                    notional_ars=notional,
                )
            )
    return bars


def build_label_variation_bars(count: int = 46) -> list[dict[str, Any]]:
    """Serie con impulsos alcistas, sacudidas bajistas y tramos laterales para cubrir los 3 outcomes de triple barrera."""
    bars: list[dict[str, Any]] = []
    px = 100.0
    for i in range(count):
        prev_px = px
        if 22 <= i <= 24:
            ret = 0.022  # Dispara barrera superior temprana
            spread = 0.014
        elif 29 <= i <= 31:
            ret = -0.024  # Dispara barrera inferior temprana
            spread = 0.015
        elif 35 <= i <= 42:
            ret = 0.0006 * math.sin(1.4 * i)  # Tramo calmo que expira por tiempo en t + H
            spread = 0.003
        else:
            ret = 0.0025 + 0.0085 * math.sin(1.25 * i)
            spread = 0.007
        px = px * math.exp(ret)
        vol = 950_000.0 * (1.0 + 0.15 * math.sin(0.9 * i))
        bars.append(make_bar(i, px, prev_px, round(vol, 2), spread_pct=spread))
    return bars


def generate_fixture_payload() -> dict[str, Any]:
    uptrend_bars = build_uptrend_bars(45, include_benchmark=True)
    uptrend_no_bench = build_uptrend_bars(45, include_benchmark=False)
    bearish_stretch_bars = build_bearish_stretch_bars(45)
    adr_bars = [
        {**b, "conversionRatio": 10.0}
        for b in build_uptrend_bars(45, include_benchmark=True)
    ]
    byma_enabled_bars = build_byma_lite_bars(60, zero_vol_30pct=False)
    byma_degraded_bars = build_byma_lite_bars(60, zero_vol_30pct=True)

    signal_cases: dict[str, Any] = {}

    # US_FULL en los 4 horizontes H in {2, 5, 10, 15}
    for h in VALID_HORIZONS:
        cfg = {
            "symbol": "AAPL",
            "universe": "US_FULL",
            "horizonBars": h,
            "externalContext": {"roundTripCostBps": 8.0},
        }
        signal_cases[f"us_full_uptrend_h{h}"] = {
            "bars": uptrend_bars,
            "config": cfg,
            "expected": oracle_signal_series(uptrend_bars, cfg)[-1],
        }

    # US_FULL estiramiento bajista
    cfg_bear = {
        "symbol": "NVDA",
        "universe": "US_FULL",
        "horizonBars": 5,
        "externalContext": {"roundTripCostBps": 10.0},
    }
    signal_cases["us_full_bearish_stretch_h5"] = {
        "bars": bearish_stretch_bars,
        "config": cfg_bear,
        "expected": oracle_signal_series(bearish_stretch_bars, cfg_bear)[-1],
    }

    # US_FULL caso con borde por debajo de roundTripCostBps -> side = 0
    cfg_high_cost = {
        "symbol": "AAPL",
        "universe": "US_FULL",
        "horizonBars": 2,
        "externalContext": {"roundTripCostBps": 120.0},
    }
    signal_cases["us_full_edge_below_cost_h2"] = {
        "bars": uptrend_bars,
        "config": cfg_high_cost,
        "expected": oracle_signal_series(uptrend_bars, cfg_high_cost)[-1],
    }

    # US_FULL benchmarkClose ausente -> cobertura parcial 3/4 + cotas Manski
    cfg_no_bench = {
        "symbol": "MSFT",
        "universe": "US_FULL",
        "horizonBars": 10,
        "externalContext": {"roundTripCostBps": 8.0},
    }
    signal_cases["us_full_missing_benchmark_manski_h10"] = {
        "bars": uptrend_no_bench,
        "config": cfg_no_bench,
        "expected": oracle_signal_series(uptrend_no_bench, cfg_no_bench)[-1],
    }

    # ADR_DUAL normal vs cclTargetIsOutlier === true
    cfg_adr_normal = {
        "symbol": "GGAL",
        "universe": "ADR_DUAL",
        "horizonBars": 5,
        "externalContext": {
            "cclLogBasisBps": 20.0,
            "cclTargetIsOutlier": False,
            "roundTripCostBps": 22.0,
            "conversionRatio": 10.0,
        },
    }
    signal_cases["adr_dual_normal_h5"] = {
        "bars": adr_bars,
        "config": cfg_adr_normal,
        "expected": oracle_signal_series(adr_bars, cfg_adr_normal)[-1],
    }

    cfg_adr_outlier = {
        "symbol": "GGAL",
        "universe": "ADR_DUAL",
        "horizonBars": 5,
        "externalContext": {
            "cclLogBasisBps": 240.0,
            "cclTargetIsOutlier": True,
            "roundTripCostBps": 22.0,
            "conversionRatio": 10.0,
        },
    }
    signal_cases["adr_dual_ccl_outlier_h5"] = {
        "bars": adr_bars,
        "config": cfg_adr_outlier,
        "expected": oracle_signal_series(adr_bars, cfg_adr_outlier)[-1],
    }

    # BYMA_LITE ENABLED, DEGRADED (30 % dias volume = 0 con sigmaTimeScaled), DEGRADED friction buffer y ABSTAIN
    cfg_byma_enabled = {
        "symbol": "BYMA_SEMI",
        "universe": "BYMA_LITE",
        "horizonBars": 5,
        "externalContext": {
            "bymaLiteGateStatus": "ENABLED",
            "roundTripCostBps": 35.0,
        },
    }
    signal_cases["byma_lite_enabled_h5"] = {
        "bars": byma_enabled_bars,
        "config": cfg_byma_enabled,
        "expected": oracle_signal_series(byma_enabled_bars, cfg_byma_enabled)[-1],
    }

    cfg_byma_degraded = {
        "symbol": "BYMA_ILLIQ30",
        "universe": "BYMA_LITE",
        "horizonBars": 10,
        "externalContext": {
            "bymaLiteGateStatus": "DEGRADED",
            "roundTripCostBps": 35.0,
        },
    }
    signal_cases["byma_lite_degraded_30pct_zero_vol_h10"] = {
        "bars": byma_degraded_bars,
        "config": cfg_byma_degraded,
        "expected": oracle_signal_series(byma_degraded_bars, cfg_byma_degraded)[-1],
    }

    cfg_byma_degraded_buffer = {
        "symbol": "BYMA_ILLIQ30",
        "universe": "BYMA_LITE",
        "horizonBars": 5,
        "externalContext": {
            "bymaLiteGateStatus": "DEGRADED",
            "roundTripCostBps": 40.0,
        },
    }
    signal_cases["byma_lite_degraded_friction_buffer_h5"] = {
        "bars": byma_degraded_bars,
        "config": cfg_byma_degraded_buffer,
        "expected": oracle_signal_series(byma_degraded_bars, cfg_byma_degraded_buffer)[-1],
    }

    cfg_byma_abstain = {
        "symbol": "BYMA_BLOCKED",
        "universe": "BYMA_LITE",
        "horizonBars": 5,
        "externalContext": {
            "bymaLiteGateStatus": "ABSTAIN",
            "roundTripCostBps": 45.0,
        },
    }
    signal_cases["byma_lite_abstain_blocked_h5"] = {
        "bars": byma_degraded_bars,
        "config": cfg_byma_abstain,
        "expected": oracle_signal_series(byma_degraded_bars, cfg_byma_abstain)[-1],
    }

    # Bordes invalidos: bars < 31, precio <= 0, roundTripCostBps < 0
    short_bars = uptrend_bars[:25]
    cfg_short = {
        "symbol": "AAPL",
        "universe": "US_FULL",
        "horizonBars": 5,
        "externalContext": {"roundTripCostBps": 8.0},
    }
    signal_cases["invalid_bars_lt_31"] = {
        "bars": short_bars,
        "config": cfg_short,
        "expected": oracle_signal_series(short_bars, cfg_short)[-1],
    }

    bad_price_bars = [dict(b) for b in uptrend_bars]
    bad_price_bars[-1] = {**bad_price_bars[-1], "close": 0.0, "low": 0.0}
    signal_cases["invalid_price_le_zero"] = {
        "bars": bad_price_bars,
        "config": cfg_short,
        "expected": oracle_signal_series(bad_price_bars, cfg_short)[-1],
    }

    cfg_neg_cost = {
        "symbol": "AAPL",
        "universe": "US_FULL",
        "horizonBars": 5,
        "externalContext": {"roundTripCostBps": -4.0},
    }
    signal_cases["invalid_negative_cost"] = {
        "bars": uptrend_bars,
        "config": cfg_neg_cost,
        "expected": oracle_signal_series(uptrend_bars, cfg_neg_cost)[-1],
    }

    # Etiquetas causales CLOSE_TO_CLOSE, NEXT_OPEN, BYMA_LITE y borde precio <= 0
    label_bars = build_label_variation_bars(46)
    bad_label_bars = [dict(b) for b in label_bars]
    bad_label_bars[27] = {**bad_label_bars[27], "close": -5.0, "low": -5.0}

    label_cases: dict[str, Any] = {
        "us_full_close_to_close_triple_barrier_h5": {
            "bars": label_bars,
            "horizonBars": 5,
            "options": {
                "universe": "US_FULL",
                "entryMode": "CLOSE_TO_CLOSE",
                "roundTripCostBps": 12.0,
                "upperBarrierMult": 1.5,
                "lowerBarrierMult": 1.5,
                "enableTripleBarrier": True,
            },
            "expected": oracle_labels(
                label_bars,
                5,
                universe="US_FULL",
                entry_mode="CLOSE_TO_CLOSE",
                round_trip_cost_bps=12.0,
                upper_mult=1.5,
                lower_mult=1.5,
                enable_triple_barrier=True,
            ),
        },
        "us_full_next_open_h2": {
            "bars": label_bars,
            "horizonBars": 2,
            "options": {
                "universe": "US_FULL",
                "entryMode": "NEXT_OPEN",
                "roundTripCostBps": 6.0,
                "upperBarrierMult": 1.5,
                "lowerBarrierMult": 1.5,
                "enableTripleBarrier": True,
            },
            "expected": oracle_labels(
                label_bars,
                2,
                universe="US_FULL",
                entry_mode="NEXT_OPEN",
                round_trip_cost_bps=6.0,
                upper_mult=1.5,
                lower_mult=1.5,
                enable_triple_barrier=True,
            ),
        },
        "byma_lite_time_scaled_labels_h10": {
            "bars": byma_degraded_bars,
            "horizonBars": 10,
            "options": {
                "universe": "BYMA_LITE",
                "entryMode": "CLOSE_TO_CLOSE",
                "roundTripCostBps": 35.0,
                "upperBarrierMult": 1.5,
                "lowerBarrierMult": 1.5,
                "enableTripleBarrier": True,
            },
            "expected": oracle_labels(
                byma_degraded_bars,
                10,
                universe="BYMA_LITE",
                entry_mode="CLOSE_TO_CLOSE",
                round_trip_cost_bps=35.0,
                upper_mult=1.5,
                lower_mult=1.5,
                enable_triple_barrier=True,
            ),
        },
        "invalid_corrupt_bar_in_label_path_h5": {
            "bars": bad_label_bars,
            "horizonBars": 5,
            "options": {
                "universe": "US_FULL",
                "entryMode": "CLOSE_TO_CLOSE",
                "roundTripCostBps": 10.0,
                "upperBarrierMult": 1.5,
                "lowerBarrierMult": 1.5,
                "enableTripleBarrier": True,
            },
            "expected": oracle_labels(
                bad_label_bars,
                5,
                universe="US_FULL",
                entry_mode="CLOSE_TO_CLOSE",
                round_trip_cost_bps=10.0,
                upper_mult=1.5,
                lower_mult=1.5,
                enable_triple_barrier=True,
            ),
        },
    }

    series_cfg = {
        "symbol": "SPY_SWING",
        "universe": "US_FULL",
        "horizonBars": 5,
        "externalContext": {"roundTripCostBps": 8.0},
    }
    series_truncation_case = {
        "bars": uptrend_bars,
        "config": series_cfg,
        "truncationIndices": [15, 29, 30, 31, 35, 40, 44],
        "expectedSeries": oracle_signal_series(uptrend_bars, series_cfg),
    }

    return {
        "signalCases": signal_cases,
        "labelCases": label_cases,
        "seriesTruncationCase": series_truncation_case,
    }


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Generate F3-1 Directional Swing reference fixture.")
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Optional output path (defaults to fixtures/directional_swing_reference.json).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = _parse_args(argv)
    repo_root = Path(__file__).resolve().parent.parent
    fixture_path = args.out if args.out is not None else (repo_root / "fixtures" / "directional_swing_reference.json")

    payload = generate_fixture_payload()
    canonical_payload = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
    payload_sha256 = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()

    document = {
        "schemaVersion": "directional-swing-reference-v1",
        "generator": "tools/gen_directional_swing_fixture.py",
        "tolerance": 1e-9,
        "payloadSha256": payload_sha256,
        "payload": payload,
    }

    serialized = json.dumps(document, indent=2, sort_keys=True, allow_nan=False) + "\n"
    fixture_path.parent.mkdir(parents=True, exist_ok=True)
    with fixture_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(serialized)

    display_path = fixture_path.relative_to(repo_root).as_posix() if fixture_path.is_relative_to(repo_root) else str(fixture_path)
    print(
        f"Generated {display_path} "
        f"(signals={len(payload['signalCases'])}, labels={len(payload['labelCases'])}, sha256={payload_sha256[:16]}...)"
    )


if __name__ == "__main__":
    main()
