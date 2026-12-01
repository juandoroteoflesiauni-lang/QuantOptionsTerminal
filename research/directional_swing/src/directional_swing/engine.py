"""F3-1 Python mirror of the pure TypeScript Causal Swing Directional Engine (DR-3).

Maintains 1:1 mathematical and governance parity with ``src/core/directional/``:
- Horizons: ``2 | 5 | 10 | 15`` sessions.
- Causal volatility: 20-return sample std in ``US_FULL`` / ``ADR_DUAL``; time-scaled
  inter-trade volatility over up to 60 sessions in ``BYMA_LITE`` (unbiased under zero-volume days).
- Five orthogonal components bounded in ``[-3, +3]`` via ``3 * tanh(x / scale)`` on strictly causal inputs.
- Manski sharp partial-identification edge bounds in bps.
- Mandatory Level-3 governance: ``EXPERIMENT_ONLY``, ``executionAuthorized=False``, ``UNVALIDATED_CORE``.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
import statistics
from typing import Any, Literal, Mapping, Sequence

DirectionalHorizon = Literal[2, 5, 10, 15]
DirectionalUniverse = Literal["US_FULL", "ADR_DUAL", "BYMA_LITE"]
DirectionalSide = Literal[-1, 0, 1]
DirectionalStatus = Literal["VALID", "DEGRADED", "ABSTAIN"]
DirectionalEntryMode = Literal["CLOSE_TO_CLOSE", "NEXT_OPEN"]

VALID_HORIZONS: tuple[int, ...] = (2, 5, 10, 15)
MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800
MIN_SWING_SIGNAL_BARS = 31
MIN_APPLICABLE_COVERAGE = 0.50

SWING_COMPONENT_WEIGHTS: dict[str, float] = {
    "trendMomentum": 0.35,
    "stretchReversion": 0.15,
    "relativeStrength": 0.20,
    "volumeParticipation": 0.15,
    "bimonetaryBasisPenalty": 0.15,
}

SWING_GOVERNANCE_META: dict[str, Any] = {
    "regimeTag": "EXPERIMENT_ONLY",
    "executionAuthorized": False,
    "validationStage": "UNVALIDATED_CORE",
}


@dataclass(frozen=True)
class CausalHorizonLabelPy:
    entry_index: int
    resolve_index: int
    entry_utc_sec: int
    resolve_utc_sec: int
    horizon_bars: int
    gross_log_return: float
    gross_simple_return_bps: float
    net_return_after_cost_bps: float
    realized_vol_entry: float
    vol_scaled_return: float
    triple_barrier_outcome: DirectionalSide


@dataclass(frozen=True)
class SwingDirectionalSignalPy:
    as_of_utc_sec: float
    symbol: str
    universe: DirectionalUniverse
    horizon_bars: int
    status: DirectionalStatus
    side: DirectionalSide
    raw_composite_score: float
    probability_up: float
    probability_down: float
    expected_gross_edge_bps: float
    expected_net_edge_bps: float
    confidence01: float
    applicable_components_count: int
    observed_components_count: int
    applicable_coverage: float
    manski_edge_bounds_bps: tuple[float, float]
    components: dict[str, float]
    round_trip_cost_bps: float
    vol_daily_entry: float
    reason_codes: tuple[str, ...]
    governance: dict[str, Any]


def _norm_zero(x: float) -> float:
    return 0.0 if x == 0.0 else float(x)


def _dedupe(seq: Sequence[str]) -> tuple[str, ...]:
    seen: list[str] = []
    for s in seq:
        if s not in seen:
            seen.append(s)
    return tuple(seen)


def _is_valid_utc_sec(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and 0 < val <= MAX_PLAUSIBLE_UTC_SEC


def _is_valid_ohlc(bar: Mapping[str, Any]) -> bool:
    for k in ("open", "high", "low", "close"):
        v = bar.get(k)
        if v is None or isinstance(v, bool) or not math.isfinite(float(v)) or float(v) <= 0.0:
            return False
    o, h, l, c = float(bar["open"]), float(bar["high"]), float(bar["low"]), float(bar["close"])
    return h >= max(o, c) and l <= min(o, c)


def _is_valid_non_missing_bar(bar: Mapping[str, Any]) -> bool:
    if bar.get("isMissingBar") is True:
        return False
    if not _is_valid_utc_sec(bar.get("timestampUtcSec")):
        return False
    if not _is_valid_ohlc(bar):
        return False
    vol = bar.get("volume")
    return vol is not None and not isinstance(vol, bool) and math.isfinite(float(vol)) and float(vol) >= 0.0


def _compute_time_scaled_vol(window_bars: Sequence[Mapping[str, Any]]) -> float:
    official: list[tuple[Mapping[str, Any], bool, float]] = []
    for i, b in enumerate(window_bars):
        if not _is_valid_utc_sec(b.get("timestampUtcSec")):
            return math.nan
        if i > 0 and int(b["timestampUtcSec"]) <= int(window_bars[i - 1]["timestampUtcSec"]):
            return math.nan
        is_off = True if b.get("isOfficialTradingDay") is None else bool(b["isOfficialTradingDay"])
        is_miss = b.get("isMissingBar") is True
        if is_off:
            if not is_miss:
                if not _is_valid_ohlc(b):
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
            official.append((b, is_miss, nv))

    traded: list[tuple[int, float]] = []
    for s_idx, (b, is_miss, nv) in enumerate(official):
        if is_miss or nv == 0.0:
            continue
        c_px = float(b["close"])
        if not math.isfinite(c_px) or c_px <= 0.0:
            return math.nan
        traded.append((s_idx, c_px))

    m = len(traded) - 1
    if m < 10:
        return math.nan

    rets: list[float] = []
    dts: list[int] = []
    for k in range(1, len(traded)):
        dt_s = traded[k][0] - traded[k - 1][0]
        if dt_s < 1:
            return math.nan
        rets.append(math.log(traded[k][1] / traded[k - 1][1]))
        dts.append(dt_s)

    sum_dt = sum(dts)
    if sum_dt <= 0:
        return math.nan

    mu_hat = math.fsum(rets) / float(sum_dt)
    w_sq = math.fsum(((r - mu_hat * dt_k) ** 2) / float(dt_k) for r, dt_k in zip(rets, dts))
    var_d = w_sq / float(m - 1)
    if not math.isfinite(var_d) or var_d <= 0.0:
        return math.nan
    return _norm_zero(math.sqrt(var_d))


def compute_causal_daily_volatility(
    bars: Sequence[Mapping[str, Any]],
    end_index: int,
    universe: DirectionalUniverse,
) -> float:
    """Estimate causal daily volatility using exclusively ``bars[0..end_index]``."""
    if end_index < 20 or end_index >= len(bars):
        return math.nan
    if universe == "BYMA_LITE":
        win_start = max(0, end_index - 59)
        return _compute_time_scaled_vol(bars[win_start : end_index + 1])

    sub = bars[end_index - 20 : end_index + 1]
    for i, b in enumerate(sub):
        if not _is_valid_non_missing_bar(b):
            return math.nan
        if i > 0 and int(b["timestampUtcSec"]) <= int(sub[i - 1]["timestampUtcSec"]):
            return math.nan
    rets = [math.log(float(sub[k]["close"]) / float(sub[k - 1]["close"])) for k in range(1, 21)]
    sd = statistics.stdev(rets)
    return _norm_zero(sd) if (math.isfinite(sd) and sd > 0.0) else math.nan


def compute_causal_ema_series(bars: Sequence[Mapping[str, Any]], period: int) -> list[float]:
    n = len(bars)
    out = [math.nan] * n
    if period < 1 or n < period:
        return out
    seed_vals: list[float] = []
    for i in range(period):
        b = bars[i]
        if b.get("isMissingBar") is True or not _is_valid_ohlc(b):
            return out
        seed_vals.append(float(b["close"]))
    prev = math.fsum(seed_vals) / float(period)
    out[period - 1] = _norm_zero(prev)
    alpha = 2.0 / float(period + 1)
    for i in range(period, n):
        b = bars[i]
        if b.get("isMissingBar") is True or not _is_valid_ohlc(b) or not math.isfinite(prev):
            prev = math.nan
            out[i] = math.nan
        else:
            prev = alpha * float(b["close"]) + (1.0 - alpha) * prev
            out[i] = _norm_zero(prev)
    return out


def compute_causal_horizon_labels(
    bars: Sequence[Mapping[str, Any]],
    horizon_bars: int,
    *,
    universe: DirectionalUniverse = "US_FULL",
    entry_mode: DirectionalEntryMode = "CLOSE_TO_CLOSE",
    round_trip_cost_bps: float = 0.0,
    upper_barrier_mult: float = 1.5,
    lower_barrier_mult: float = 1.5,
    enable_triple_barrier: bool = True,
) -> tuple[CausalHorizonLabelPy, ...]:
    """Compute causal horizon labels with exact triple-barrier resolution index for dynamic purging."""
    if horizon_bars not in VALID_HORIZONS:
        raise ValueError(f"horizon_bars must be in {VALID_HORIZONS}, got {horizon_bars!r}")
    if len(bars) == 0:
        return ()

    for i, b in enumerate(bars):
        if not _is_valid_utc_sec(b.get("timestampUtcSec")):
            raise ValueError(f"Invalid timestampUtcSec at index {i}")
        if i > 0 and int(b["timestampUtcSec"]) <= int(bars[i - 1]["timestampUtcSec"]):
            raise ValueError(f"Non-monotonic timestampUtcSec at index {i}")

    valid_cost = math.isfinite(round_trip_cost_bps) and round_trip_cost_bps >= 0.0
    valid_mults = (
        math.isfinite(upper_barrier_mult)
        and upper_barrier_mult > 0.0
        and math.isfinite(lower_barrier_mult)
        and lower_barrier_mult > 0.0
    )
    sqrt_h = math.sqrt(float(horizon_bars))
    labels: list[CausalHorizonLabelPy] = []

    for t in range(len(bars) - horizon_bars):
        vol_t = compute_causal_daily_volatility(bars, t, universe)
        if entry_mode == "CLOSE_TO_CLOSE":
            entry_px = float(bars[t]["close"]) if _is_valid_non_missing_bar(bars[t]) else math.nan
        else:
            entry_px = float(bars[t + 1]["open"]) if _is_valid_non_missing_bar(bars[t + 1]) else math.nan

        resolve_idx = t + horizon_bars
        tb_outcome: DirectionalSide = 0
        corrupted = False

        if (
            enable_triple_barrier
            and valid_mults
            and math.isfinite(entry_px)
            and entry_px > 0.0
            and math.isfinite(vol_t)
            and vol_t > 0.0
        ):
            up_b = upper_barrier_mult * vol_t * sqrt_h
            dn_b = lower_barrier_mult * vol_t * sqrt_h
            for k in range(t + 1, t + horizon_bars + 1):
                sb = bars[k]
                if sb.get("isMissingBar") is True:
                    continue
                vol_v = sb.get("volume")
                if not _is_valid_ohlc(sb) or vol_v is None or isinstance(vol_v, bool) or not math.isfinite(float(vol_v)) or float(vol_v) < 0.0:
                    corrupted = True
                    resolve_idx = k
                    tb_outcome = 0
                    break
                up_r = math.log(float(sb["high"]) / entry_px)
                dn_r = math.log(float(sb["low"]) / entry_px)
                hit_u = up_r >= up_b
                hit_d = dn_r <= -dn_b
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
                    tb_outcome = 1 if cl_r >= up_b else (-1 if cl_r <= -dn_b else 0)
                    break
        else:
            for k in range(t + 1, t + horizon_bars + 1):
                sb = bars[k]
                if sb.get("isMissingBar") is True:
                    continue
                vol_v = sb.get("volume")
                if not _is_valid_ohlc(sb) or vol_v is None or isinstance(vol_v, bool) or not math.isfinite(float(vol_v)) or float(vol_v) < 0.0:
                    corrupted = True
                    break

        res_bar = bars[resolve_idx]
        exit_px = float(res_bar["close"]) if (not corrupted and _is_valid_non_missing_bar(res_bar)) else math.nan
        ok_px = (
            (not corrupted)
            and ((not enable_triple_barrier) or valid_mults)
            and math.isfinite(entry_px)
            and entry_px > 0.0
            and math.isfinite(exit_px)
            and exit_px > 0.0
        )

        gross_log = _norm_zero(math.log(exit_px / entry_px)) if ok_px else math.nan
        gross_bps = _norm_zero(((exit_px - entry_px) / entry_px) * 10_000.0) if ok_px else math.nan
        net_bps = _norm_zero(gross_bps - round_trip_cost_bps) if (ok_px and valid_cost) else math.nan
        vol_scaled = (
            _norm_zero(gross_log / (vol_t * sqrt_h))
            if (ok_px and math.isfinite(vol_t) and vol_t > 0.0)
            else math.nan
        )

        labels.append(
            CausalHorizonLabelPy(
                entry_index=t,
                resolve_index=resolve_idx,
                entry_utc_sec=int(bars[t]["timestampUtcSec"]),
                resolve_utc_sec=int(res_bar["timestampUtcSec"]),
                horizon_bars=horizon_bars,
                gross_log_return=gross_log,
                gross_simple_return_bps=gross_bps,
                net_return_after_cost_bps=net_bps,
                realized_vol_entry=vol_t,
                vol_scaled_return=vol_scaled,
                triple_barrier_outcome=tb_outcome if ok_px else 0,
            )
        )

    return tuple(labels)


def _nan_components() -> dict[str, float]:
    return {
        "trendMomentumZ": math.nan,
        "stretchReversionZ": math.nan,
        "relativeStrengthZ": math.nan,
        "volumeParticipationZ": math.nan,
        "bimonetaryBasisPenaltyZ": math.nan,
    }


def _abstain_signal(
    *,
    as_of_sec: float,
    symbol: str,
    universe: DirectionalUniverse,
    horizon_bars: int,
    cost_bps: float,
    vol_daily: float,
    components: dict[str, float],
    app_count: int,
    obs_count: int,
    app_cov: float,
    reasons: Sequence[str],
) -> SwingDirectionalSignalPy:
    return SwingDirectionalSignalPy(
        as_of_utc_sec=as_of_sec,
        symbol=symbol,
        universe=universe,
        horizon_bars=horizon_bars,
        status="ABSTAIN",
        side=0,
        raw_composite_score=math.nan,
        probability_up=math.nan,
        probability_down=math.nan,
        expected_gross_edge_bps=math.nan,
        expected_net_edge_bps=math.nan,
        confidence01=math.nan,
        applicable_components_count=app_count,
        observed_components_count=obs_count,
        applicable_coverage=app_cov,
        manski_edge_bounds_bps=(math.nan, math.nan),
        components=dict(components),
        round_trip_cost_bps=cost_bps,
        vol_daily_entry=vol_daily,
        reason_codes=_dedupe(reasons),
        governance=dict(SWING_GOVERNANCE_META),
    )


def evaluate_swing_directional_series(
    bars: Sequence[Mapping[str, Any]],
    *,
    symbol: str,
    universe: DirectionalUniverse,
    horizon_bars: int,
    round_trip_cost_bps: float,
    byma_lite_gate_status: str | None = None,
    ccl_log_basis_bps: float | None = None,
    ccl_target_is_outlier: bool = False,
    external_context_by_bar: Sequence[Mapping[str, Any]] | None = None,
    edge_scale_factor: float = 0.25,
    degraded_cost_multiplier: float = 1.5,
) -> tuple[SwingDirectionalSignalPy, ...]:
    """Evaluate strictly causal swing directional trajectory ``0..len(bars)-1``."""
    n = len(bars)
    if n == 0:
        return ()

    app_count = 5 if universe == "ADR_DUAL" else 4
    ema10 = compute_causal_ema_series(bars, 10)
    ema20 = compute_causal_ema_series(bars, 20)
    ema30 = compute_causal_ema_series(bars, 30)

    prefix_ts_err = False
    prefix_bar_err = False
    out: list[SwingDirectionalSignalPy] = []

    for idx in range(n):
        b = bars[idx]
        if not _is_valid_utc_sec(b.get("timestampUtcSec")):
            prefix_ts_err = True
        elif idx > 0 and int(b["timestampUtcSec"]) <= int(bars[idx - 1]["timestampUtcSec"]):
            prefix_ts_err = True

        if b.get("isMissingBar") is not True:
            vol_v = b.get("volume")
            if not _is_valid_ohlc(b) or vol_v is None or isinstance(vol_v, bool) or not math.isfinite(float(vol_v)) or float(vol_v) < 0.0:
                prefix_bar_err = True

        as_of = float(b["timestampUtcSec"]) if _is_valid_utc_sec(b.get("timestampUtcSec")) else math.nan

        if external_context_by_bar is not None:
            ctx = external_context_by_bar[idx]
            cost_raw = ctx.get("roundTripCostBps", round_trip_cost_bps)
            gate_status = ctx.get("bymaLiteGateStatus", byma_lite_gate_status)
            basis_bps = ctx.get("cclLogBasisBps", ccl_log_basis_bps)
            is_outlier_flag = bool(ctx.get("cclTargetIsOutlier", ccl_target_is_outlier))
        else:
            cost_raw = round_trip_cost_bps
            gate_status = byma_lite_gate_status
            basis_bps = ccl_log_basis_bps
            is_outlier_flag = ccl_target_is_outlier

        cost_ok = cost_raw is not None and not isinstance(cost_raw, bool) and math.isfinite(float(cost_raw)) and float(cost_raw) >= 0.0
        cfg_ok = (
            horizon_bars in VALID_HORIZONS
            and cost_ok
            and math.isfinite(edge_scale_factor)
            and edge_scale_factor > 0.0
            and math.isfinite(degraded_cost_multiplier)
            and degraded_cost_multiplier >= 1.0
        )
        if not cfg_ok:
            out.append(
                _abstain_signal(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=_norm_zero(float(cost_raw)) if cost_ok else math.nan,
                    vol_daily=math.nan,
                    components=_nan_components(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=math.nan,
                    reasons=("INVALID_COST_CONFIG",),
                )
            )
            continue

        cost_bps = _norm_zero(float(cost_raw))

        if universe == "BYMA_LITE" and gate_status == "ABSTAIN":
            out.append(
                _abstain_signal(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=math.nan,
                    components=_nan_components(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=math.nan,
                    reasons=("ILLIQUID_BYMA_LITE_BLOCKED",),
                )
            )
            continue

        if prefix_ts_err:
            out.append(
                _abstain_signal(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=math.nan,
                    components=_nan_components(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=math.nan,
                    reasons=("NON_MONOTONIC_TIMESTAMPS",),
                )
            )
            continue

        if prefix_bar_err or not _is_valid_non_missing_bar(b):
            out.append(
                _abstain_signal(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=math.nan,
                    components=_nan_components(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=math.nan,
                    reasons=("INVALID_BAR_INPUT",),
                )
            )
            continue

        if idx + 1 < MIN_SWING_SIGNAL_BARS:
            out.append(
                _abstain_signal(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=math.nan,
                    components=_nan_components(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=math.nan,
                    reasons=("INSUFFICIENT_BAR_HISTORY",),
                )
            )
            continue

        vol_t = compute_causal_daily_volatility(bars, idx, universe)
        if not math.isfinite(vol_t) or vol_t <= 0.0:
            out.append(
                _abstain_signal(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=math.nan,
                    components=_nan_components(),
                    app_count=app_count,
                    obs_count=0,
                    app_cov=math.nan,
                    reasons=("VOLATILITY_UNAVAILABLE",),
                )
            )
            continue

        reasons: list[str] = []
        b_prev20 = bars[idx - 20]

        trend_z = math.nan
        if (
            _is_valid_non_missing_bar(b_prev20)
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
            trend_z = _norm_zero(3.0 * math.tanh(x_trend / 1.5))

        stretch_z = math.nan
        if math.isfinite(ema20[idx]) and ema20[idx] > 0.0:
            dist_sig = math.log(float(b["close"]) / ema20[idx]) / vol_t
            if abs(dist_sig) <= 1.5:
                stretch_z = 0.0
            else:
                sgn = 1.0 if dist_sig > 0.0 else -1.0
                x_stretch = -sgn * (abs(dist_sig) - 1.5)
                stretch_z = _norm_zero(3.0 * math.tanh(x_stretch / 2.0))
                reasons.append("STRETCH_CLIMAX_DAMPENING")

        rs_z = math.nan
        bc_now = b.get("benchmarkClose")
        bc_prev20 = b_prev20.get("benchmarkClose")
        if (
            _is_valid_non_missing_bar(b_prev20)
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
            rs_z = _norm_zero(3.0 * math.tanh(x_rs / 1.5))
        else:
            reasons.append("BENCHMARK_MISSING")

        vol_z = math.nan
        max_lb = 5 if universe == "BYMA_LITE" else 1
        prev_close = math.nan
        for j in range(idx - 1, max(-1, idx - 1 - max_lb), -1):
            if j >= 0 and _is_valid_non_missing_bar(bars[j]):
                prev_close = float(bars[j]["close"])
                break

        if float(b["volume"]) > 0.0 and math.isfinite(prev_close) and prev_close > 0.0:
            prior_vols = [
                float(bars[j]["volume"])
                for j in range(idx - 20, idx)
                if _is_valid_non_missing_bar(bars[j])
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
                        vol_z = _norm_zero(3.0 * math.tanh(x_vol / 1.0))
                else:
                    reasons.append("VOLUME_PARTICIPATION_UNAVAILABLE")
            else:
                reasons.append("VOLUME_PARTICIPATION_UNAVAILABLE")
        else:
            reasons.append("VOLUME_PARTICIPATION_UNAVAILABLE")

        base_w_sum = 0.0
        for val_c, w_c in (
            (trend_z, SWING_COMPONENT_WEIGHTS["trendMomentum"]),
            (stretch_z, SWING_COMPONENT_WEIGHTS["stretchReversion"]),
            (rs_z, SWING_COMPONENT_WEIGHTS["relativeStrength"]),
            (vol_z, SWING_COMPONENT_WEIGHTS["volumeParticipation"]),
        ):
            if math.isfinite(val_c):
                base_w_sum += w_c * val_c

        basis_z = math.nan
        is_outlier = universe == "ADR_DUAL" and is_outlier_flag
        if universe == "ADR_DUAL":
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
                    max_no_flip = min(3.0, abs(base_w_sum) / SWING_COMPONENT_WEIGHTS["bimonetaryBasisPenalty"])
                    pen_mag = min(raw_pen, max_no_flip)
                    b_sgn = 1.0 if base_w_sum > 0.0 else -1.0
                    basis_z = _norm_zero(-b_sgn * pen_mag)

        comps = {
            "trendMomentumZ": trend_z,
            "stretchReversionZ": stretch_z,
            "relativeStrengthZ": rs_z,
            "volumeParticipationZ": vol_z,
            "bimonetaryBasisPenaltyZ": basis_z,
        }

        entries = [
            (trend_z, SWING_COMPONENT_WEIGHTS["trendMomentum"]),
            (stretch_z, SWING_COMPONENT_WEIGHTS["stretchReversion"]),
            (rs_z, SWING_COMPONENT_WEIGHTS["relativeStrength"]),
            (vol_z, SWING_COMPONENT_WEIGHTS["volumeParticipation"]),
        ]
        if universe == "ADR_DUAL":
            entries.append((basis_z, SWING_COMPONENT_WEIGHTS["bimonetaryBasisPenalty"]))

        obs_cnt = sum(1 for v, _ in entries if math.isfinite(v))
        obs_w = math.fsum(w for v, w in entries if math.isfinite(v))
        tot_w = math.fsum(w for _, w in entries)
        w_score_sum = math.fsum(w * v for v, w in entries if math.isfinite(v))
        app_cov = _norm_zero(float(obs_cnt) / float(app_count))

        if obs_cnt == 0 or obs_w <= 0.0 or app_cov < MIN_APPLICABLE_COVERAGE:
            reasons.append("LOW_APPLICABLE_COVERAGE")
            out.append(
                _abstain_signal(
                    as_of_sec=as_of,
                    symbol=symbol,
                    universe=universe,
                    horizon_bars=horizon_bars,
                    cost_bps=cost_bps,
                    vol_daily=vol_t,
                    components=comps,
                    app_count=app_count,
                    obs_count=obs_cnt,
                    app_cov=app_cov,
                    reasons=reasons,
                )
            )
            continue

        raw_score = _norm_zero(w_score_sum / obs_w)
        p_up = _norm_zero(1.0 / (1.0 + math.exp(-raw_score)))
        p_dn = _norm_zero(1.0 - p_up)
        h_vol_bps = vol_t * math.sqrt(float(horizon_bars)) * 10_000.0
        gross_scale_bps = h_vol_bps * edge_scale_factor
        gross_edge = _norm_zero((2.0 * p_up - 1.0) * gross_scale_bps)
        net_edge = _norm_zero(abs(gross_edge) - cost_bps)
        conf01 = _norm_zero(abs(2.0 * p_up - 1.0) * app_cov)

        miss_w = max(0.0, tot_w - obs_w)
        s_min = (w_score_sum - 3.0 * miss_w) / tot_w
        s_max = (w_score_sum + 3.0 * miss_w) / tot_w
        g_min = (2.0 / (1.0 + math.exp(-s_min)) - 1.0) * gross_scale_bps
        g_max = (2.0 / (1.0 + math.exp(-s_max)) - 1.0) * gross_scale_bps
        if raw_score >= 0.0:
            manski_bounds = (_norm_zero(g_min - cost_bps), _norm_zero(g_max - cost_bps))
        else:
            manski_bounds = (_norm_zero(-g_max - cost_bps), _norm_zero(-g_min - cost_bps))

        is_byma_deg = universe == "BYMA_LITE" and gate_status == "DEGRADED"
        is_partial = obs_cnt < app_count
        if is_byma_deg:
            reasons.append("BYMA_LITE_GATE_DEGRADED")
        if is_partial:
            reasons.append("PARTIAL_APPLICABLE_COVERAGE")

        status: DirectionalStatus = "DEGRADED" if (is_byma_deg or is_outlier or is_partial) else "VALID"
        req_gross = cost_bps * degraded_cost_multiplier if is_byma_deg else cost_bps

        side: DirectionalSide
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

        out.append(
            SwingDirectionalSignalPy(
                as_of_utc_sec=as_of,
                symbol=symbol,
                universe=universe,
                horizon_bars=horizon_bars,
                status=status,
                side=side,
                raw_composite_score=raw_score,
                probability_up=p_up,
                probability_down=p_dn,
                expected_gross_edge_bps=gross_edge,
                expected_net_edge_bps=net_edge,
                confidence01=conf01,
                applicable_components_count=app_count,
                observed_components_count=obs_cnt,
                applicable_coverage=app_cov,
                manski_edge_bounds_bps=manski_bounds,
                components=comps,
                round_trip_cost_bps=cost_bps,
                vol_daily_entry=vol_t,
                reason_codes=_dedupe(reasons),
                governance=dict(SWING_GOVERNANCE_META),
            )
        )

    return tuple(out)
